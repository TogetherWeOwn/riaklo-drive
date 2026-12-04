use drive_core::tenant::TenantConfig;
use kofra_s3::{Client, Credentials, Error as S3Error, ListOptions, WorkersTransport};
use serde::Serialize;
use subtle::ConstantTimeEq;
use uuid::Uuid;
use worker::{event, Context, Env, Method, Request, Response, Result};

const FIXTURE: &[u8] = b"synthetic object for bucket scope smoke\n";

#[derive(Serialize)]
struct Receipt<'a> {
    request_id: &'a str,
    result: &'static str,
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let request_id = Uuid::new_v4().to_string();
    let (status, result) =
        if req.method() == Method::Post && req.path() == "/smoke" && authorized(&req, &env) {
            match run(&env, &request_id).await {
                Ok(()) => (200, "staging_round_trip_and_production_denials_verified"),
                Err("tenant_disabled") => (503, "tenant_disabled"),
                Err(step) => (502, step),
            }
        } else {
            (404, "not_found")
        };

    let mut response = Response::from_json(&Receipt {
        request_id: &request_id,
        result,
    })?
    .with_status(status);
    response.headers_mut().set("cache-control", "no-store")?;
    response.headers_mut().set("x-request-id", &request_id)?;
    Ok(response)
}

fn authorized(req: &Request, env: &Env) -> bool {
    let Ok(expected) = env.secret("SMOKE_TOKEN") else {
        return false;
    };
    let Ok(Some(header)) = req.headers().get("authorization") else {
        return false;
    };
    let expected = expected.to_string();
    let Some(token) = header.strip_prefix("Bearer ") else {
        return false;
    };
    expected.len() >= 32 && bool::from(token.as_bytes().ct_eq(expected.as_bytes()))
}

async fn run(env: &Env, request_id: &str) -> std::result::Result<(), &'static str> {
    let var = |name: &str| {
        env.var(name)
            .map(|v| v.to_string())
            .map_err(|_| "configuration")
    };
    let tenant = TenantConfig::load(
        |name| var(name).ok(),
        |name| env.secret(name).ok().map(|value| value.to_string()),
    )
    .map_err(|_| "configuration")?
    .ok_or("tenant_disabled")?;
    let staging = tenant.bucket;
    let production = var("KOFRA_PRODUCTION_BUCKET")?;
    if staging == production {
        return Err("configuration_same_bucket");
    }
    let credentials = Credentials::new(&tenant.access_key_id, &tenant.secret_access_key)
        .map_err(|_| "configuration")?;
    let client = Client::new(
        &tenant.endpoint,
        &tenant.region,
        credentials,
        WorkersTransport,
    )
    .map_err(|_| "configuration")?;
    let key = format!("{}/{request_id}", var("SMOKE_PREFIX")?);

    let put = client
        .put(
            &staging,
            &key,
            FIXTURE.to_vec(),
            Some("application/octet-stream"),
        )
        .await;
    let matches = put.is_ok()
        && client
            .get(&staging, &key)
            .await
            .is_ok_and(|object| object.body == FIXTURE);
    // A timed-out PUT can still have committed, so always try to remove the fixture.
    if client.delete(&staging, &key).await.is_err() {
        return Err("staging_cleanup_required");
    }
    if !matches!(client.get(&staging, &key).await, Err(S3Error::Service { status, code: Some(code), .. }) if status.as_u16() == 404 && code == "NoSuchKey")
    {
        return Err("staging_absence_unverified");
    }
    if !matches {
        return Err("staging_round_trip_failed");
    }

    let listing = client
        .list(
            &production,
            ListOptions {
                prefix: Some(&key),
                max_keys: Some(1),
                ..ListOptions::default()
            },
        )
        .await;
    require_denial(listing, "production_list_denial_unverified")?;
    require_denial(
        client.get(&production, &key).await,
        "production_get_denial_unverified",
    )?;
    require_denial(
        client.delete(&production, &key).await,
        "production_delete_denial_unverified",
    )?;
    let put = client
        .put(
            &production,
            &key,
            FIXTURE.to_vec(),
            Some("application/octet-stream"),
        )
        .await;
    if require_denial(put, "production_put_denial_unverified").is_err() {
        // The operation may have created only this run's unique synthetic object.
        return match client.delete(&production, &key).await {
            Ok(()) => Err("production_put_denial_unverified"),
            Err(_) => Err("production_cleanup_required"),
        };
    }
    Ok(())
}

fn require_denial<T>(
    result: std::result::Result<T, S3Error>,
    step: &'static str,
) -> std::result::Result<(), &'static str> {
    match result {
        Err(S3Error::Service {
            status,
            code: Some(code),
            ..
        }) if status.as_u16() == 403 && code == "AccessDenied" => Ok(()),
        _ => Err(step),
    }
}
