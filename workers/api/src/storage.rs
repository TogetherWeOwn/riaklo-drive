//! Private service binding for the web Worker's authenticated transfer coordinator.
use std::time::Duration;

use futures_util::StreamExt;
use kofra_s3::{Client, CompletedPart, Credentials, Error as S3Error, WorkersTransport};
use serde::Deserialize;
use worker::{Env, Method, Request, Response, Result};

const PART_BYTES: usize = 5 * 1024 * 1024;
const SIGNED_GET_SECONDS: u64 = 60;
const CONTENT_TYPE: &str = "application/octet-stream";

#[derive(Deserialize)]
struct Completion {
    size: u64,
    parts: Vec<Part>,
}

#[derive(Deserialize)]
struct Part {
    number: u16,
    etag: String,
}

struct Storage {
    client: Client<WorkersTransport>,
    bucket: String,
    prefix: String,
}

impl Storage {
    fn from_env(env: &Env) -> Result<Self> {
        let read = |key| env.var(key).map(|value| value.to_string());
        let access_key = env.secret("KOFRA_S3_ACCESS_KEY_ID")?.to_string();
        let secret = env.secret("KOFRA_S3_SECRET_ACCESS_KEY")?.to_string();
        let prefix = read("KOFRA_S3_PREFIX")?;
        if prefix.is_empty()
            || !prefix.split('/').all(|segment| {
                !segment.is_empty()
                    && segment.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
                    })
            })
        {
            return Err("invalid storage prefix".into());
        }
        let credentials =
            Credentials::new(&access_key, &secret).map_err(|_| "invalid storage credentials")?;
        let client = Client::new(
            &read("KOFRA_S3_ENDPOINT")?,
            &read("KOFRA_S3_REGION")?,
            credentials,
            WorkersTransport,
        )
        .map_err(|_| "invalid storage configuration")?;
        Ok(Self {
            client,
            bucket: read("KOFRA_S3_BUCKET")?,
            prefix,
        })
    }

    async fn dispatch(&self, mut req: Request, object: &str) -> Result<Response> {
        let key = format!("{}/{}", self.prefix, object);
        let bucket = &self.bucket;
        let url = req.url()?;
        let id = url.query_pairs().find(|(name, _)| name == "uploadId");
        let upload_id = id.as_ref().map(|(_, value)| value.as_ref());
        match (req.method(), upload_id) {
            (Method::Post, None) => self
                .client
                .initiate_multipart(bucket, &key, Some(CONTENT_TYPE))
                .await
                .map_err(upstream)
                .and_then(|id| Response::from_json(&id)),
            (Method::Put, None) => self
                .client
                .put(bucket, &key, vec![], Some(CONTENT_TYPE))
                .await
                .map_err(upstream)
                .and_then(|_| Response::from_json(&())),
            (Method::Put, Some(id)) => {
                let part = url
                    .query_pairs()
                    .find(|(name, _)| name == "part")
                    .and_then(|(_, value)| value.parse::<u16>().ok())
                    .filter(|value| (1..=10_000).contains(value));
                let Some(part) = part else {
                    return Response::error("invalid part", 400);
                };
                let Some(bytes) = bounded_body(&mut req, PART_BYTES).await? else {
                    return Response::error("part too large", 413);
                };
                let saved = self
                    .client
                    .upload_part(bucket, &key, id, part, bytes)
                    .await
                    .map_err(upstream)?;
                Response::from_json(&saved.etag)
            }
            (Method::Post, Some(id)) => {
                let Some(body) = bounded_body(&mut req, 16 * 1024).await? else {
                    return Response::error("manifest too large", 413);
                };
                let Completion { size, parts } =
                    serde_json::from_slice(&body).map_err(|_| "invalid manifest")?;
                let parts: Vec<_> = parts
                    .into_iter()
                    .map(|part| CompletedPart {
                        part_number: part.number,
                        etag: part.etag,
                    })
                    .collect();
                if self
                    .client
                    .complete_multipart(bucket, &key, id, &parts)
                    .await
                    .is_err()
                {
                    // A lost completion response can leave the uniquely reserved key committed.
                    // This key is never shared with any other upload or object writer.
                    let metadata = self.client.head(bucket, &key).await.map_err(upstream)?;
                    let saved = metadata
                        .get("content-length")
                        .and_then(|length| length.to_str().ok())
                        .and_then(|length| length.parse::<u64>().ok());
                    if saved != Some(size) {
                        return Err("storage size mismatch".into());
                    }
                }
                Response::from_json(&())
            }
            (Method::Delete, Some(id)) => {
                match self.client.abort_multipart(bucket, &key, id).await {
                    Ok(()) => {}
                    Err(S3Error::Service {
                        status,
                        code: Some(code),
                        ..
                    }) if status.as_u16() == 404 && code == "NoSuchUpload" => {}
                    Err(error) => return Err(upstream(error)),
                }
                Response::from_json(&())
            }
            (Method::Delete, None) => {
                self.client.delete(bucket, &key).await.map_err(upstream)?;
                Response::from_json(&())
            }
            (Method::Get, None) => {
                let url = self
                    .client
                    .presign_get(bucket, &key, Duration::from_secs(SIGNED_GET_SECONDS))
                    .map_err(upstream)?;
                Response::from_json(&url.as_str())
            }
            _ => Response::error("invalid operation", 405),
        }
    }
}

fn upstream(_: S3Error) -> worker::Error {
    "storage operation failed".into()
}

async fn bounded_body(req: &mut Request, limit: usize) -> Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    let mut stream = req.stream()?;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        if chunk.len() > limit - bytes.len() {
            return Ok(None);
        }
        bytes.extend(chunk);
    }
    Ok(Some(bytes))
}

pub(crate) async fn fetch(req: Request, env: &Env) -> Result<Response> {
    let path = req.path();
    let Some(object) = path.strip_prefix("/objects/") else {
        return Response::error("not found", 404);
    };
    if req.url()?.host_str() != Some("storage.internal")
        || object.len() != 36
        || !object
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Response::error("not found", 404);
    }
    let Ok(storage) = Storage::from_env(env) else {
        return Response::error("storage unavailable", 503);
    };
    match storage.dispatch(req, object).await {
        Ok(response) => Ok(response),
        Err(_) => Response::error("storage unavailable", 502),
    }
}
