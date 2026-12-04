use std::fmt;

const ENABLED: &str = "KOFRA_TENANT_ENABLED";

pub struct TenantConfig {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum TenantConfigError {
    InvalidFlag,
    MissingSecret(&'static str),
    MissingVariable(&'static str),
}

impl fmt::Display for TenantConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidFlag => write!(f, "{ENABLED} must be true or false"),
            Self::MissingSecret(name) => write!(f, "{ENABLED}=true requires Worker secret {name}"),
            Self::MissingVariable(name) => {
                write!(f, "{ENABLED}=true requires Worker variable {name}")
            }
        }
    }
}

impl TenantConfig {
    pub fn load(
        var: impl Fn(&str) -> Option<String>,
        secret: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>, TenantConfigError> {
        match var(ENABLED).as_deref() {
            None | Some("false") => return Ok(None),
            Some("true") => {}
            Some(_) => return Err(TenantConfigError::InvalidFlag),
        }

        let secret = |name| {
            secret(name)
                .filter(|value| !value.trim().is_empty())
                .ok_or(TenantConfigError::MissingSecret(name))
        };
        let var = |name| {
            var(name)
                .filter(|value| !value.trim().is_empty())
                .ok_or(TenantConfigError::MissingVariable(name))
        };
        Ok(Some(Self {
            access_key_id: secret("KOFRA_ACCESS_KEY_ID")?,
            secret_access_key: secret("KOFRA_SECRET_ACCESS_KEY")?,
            endpoint: var("KOFRA_ENDPOINT")?,
            region: var("KOFRA_REGION")?,
            bucket: var("KOFRA_BUCKET")?,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_config_skips_all_storage_bindings() {
        for flag in [None, Some("false")] {
            let result = TenantConfig::load(
                |name| {
                    assert_eq!(name, ENABLED);
                    flag.map(str::to_owned)
                },
                |_| panic!("the disabled path read a secret"),
            );
            assert!(result.unwrap().is_none());
        }
    }

    #[test]
    fn enabled_config_names_missing_or_blank_worker_secrets() {
        for missing in ["KOFRA_ACCESS_KEY_ID", "KOFRA_SECRET_ACCESS_KEY"] {
            for value in [None, Some(" ")] {
                let result = TenantConfig::load(
                    |name| (name == ENABLED).then(|| "true".to_owned()),
                    |name| {
                        if name == missing {
                            value.map(str::to_owned)
                        } else {
                            Some("fixture".to_owned())
                        }
                    },
                );
                let error = result.err().unwrap();
                assert_eq!(error, TenantConfigError::MissingSecret(missing));
                assert_eq!(
                    error.to_string(),
                    format!("{ENABLED}=true requires Worker secret {missing}")
                );
            }
        }
    }

    #[test]
    fn invalid_flag_fails_before_reading_secrets() {
        let result = TenantConfig::load(|_| Some("tru".to_owned()), |_| panic!("read a secret"));
        assert_eq!(result.err(), Some(TenantConfigError::InvalidFlag));
    }
}
