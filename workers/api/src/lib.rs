use drive_core::tenant::TenantConfig;
use suite_core::billing::{Catalog, Subscriptions};
use suite_core::edge_security::{LOCKED_CSP, RESPONSE_HEADERS};
// Present only to turn on tracing's `release_max_level_off` feature (see Cargo.toml).
use tracing as _;
use uuid::Uuid;
use worker::*;

#[cfg(target_arch = "wasm32")]
mod storage;

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let mut response = match respond(req, env).await {
        Ok(response) => response,
        Err(_) => Response::error("Storage request failed", 500)?,
    };
    if response.status_code() >= 400 && !response.headers().has("x-request-id")? {
        let request_id = Uuid::new_v4().to_string();
        let status = response.status_code();
        // Client errors use the router's fixed messages. Keep provider failures generic.
        let message = if status < 500 {
            response.text().await?
        } else {
            "Storage request failed".to_owned()
        };
        response = Response::error(format!("{message} (request ID {request_id})"), status)?;
        response.headers_mut().set("cache-control", "no-store")?;
        response.headers_mut().set("x-request-id", &request_id)?;
    }
    let headers = response.headers_mut();
    for (name, value) in RESPONSE_HEADERS {
        if !headers.has(name)? {
            headers.set(name, value)?;
        }
    }
    if !headers.has("Content-Security-Policy")? {
        headers.set("Content-Security-Policy", LOCKED_CSP)?;
    }
    Ok(response)
}

async fn respond(req: Request, env: Env) -> Result<Response> {
    if req.path() == "/beta/evaluation" {
        return evaluation(req.method(), &env);
    }
    // Worker bindings are available when the first request arrives.
    let tenant = match TenantConfig::load(
        |name| env.var(name).ok().map(|value| value.to_string()),
        |name| env.secret(name).ok().map(|value| value.to_string()),
    ) {
        Ok(tenant) => tenant,
        Err(error) => {
            let request_id = Uuid::new_v4().to_string();
            let mut response = Response::error(
                format!("Storage startup failed: {error} (request ID {request_id})"),
                503,
            )?;
            response.headers_mut().set("cache-control", "no-store")?;
            response.headers_mut().set("x-request-id", &request_id)?;
            return Ok(response);
        }
    };

    let app = env
        .var("APP_NAME")
        .map(|v| v.to_string())
        .unwrap_or_default();
    let sha = env
        .var("GIT_SHA")
        .map(|v| v.to_string())
        .unwrap_or_default();
    match (req.path().as_str(), tenant) {
        ("/health", _) => {
            let mut r = Response::ok(drive_core::health_body(&app, &sha))?;
            r.headers_mut().set("content-type", "application/json")?;
            Ok(r)
        }
        #[cfg(target_arch = "wasm32")]
        (path, Some(tenant)) if path.starts_with("/objects/") => {
            storage::fetch(req, &env, tenant).await
        }
        _ => Response::error("not found", 404),
    }
}

fn evaluation(method: Method, env: &Env) -> Result<Response> {
    if method != Method::Get
        || !env
            .var("BETA_LIMITS_ENABLED")
            .is_ok_and(|value| value.to_string() == "true")
    {
        return Response::error("not found", 404);
    }
    let limit = env
        .var("BETA_BILLING_CATALOG")
        .ok()
        .and_then(|value| evaluation_limit(&value.to_string()));
    match limit {
        Some(limit) => Response::from_json(&limit),
        None => Response::error("Evaluation allowance unavailable", 503),
    }
}

fn evaluation_limit(config: &str) -> Option<u64> {
    let catalog = Catalog::from_json(config).ok()?;
    let entitlements = catalog
        .resolve(&Subscriptions {
            drive_evaluation: true,
            ..Subscriptions::default()
        })
        .ok()?;
    let terms = catalog.storage_terms(&entitlements, None).ok()?;
    Some(terms.storage_limit_bytes())
}
