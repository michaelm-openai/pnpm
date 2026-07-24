use serde::{Deserialize, Serialize};

/// A patch entry in the `patchedDependencies` section of a pnpm lockfile.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum PatchedDependency {
    Hash(String),
    Patch {
        hash: String,
        #[serde(default)]
        path: Option<String>,
    },
}

impl PatchedDependency {
    #[must_use]
    pub fn hash(&self) -> &str {
        match self {
            Self::Hash(hash) | Self::Patch { hash, .. } => hash,
        }
    }

    #[must_use]
    pub fn path(&self) -> Option<&str> {
        match self {
            Self::Hash(_) => None,
            Self::Patch { path, .. } => path.as_deref(),
        }
    }
}

impl PartialEq for PatchedDependency {
    fn eq(&self, other: &Self) -> bool {
        self.hash() == other.hash()
    }
}

impl Eq for PatchedDependency {}

impl Serialize for PatchedDependency {
    fn serialize<Serializer>(
        &self,
        serializer: Serializer,
    ) -> Result<Serializer::Ok, Serializer::Error>
    where
        Serializer: serde::Serializer,
    {
        self.hash().serialize(serializer)
    }
}

impl From<String> for PatchedDependency {
    fn from(hash: String) -> Self {
        Self::Hash(hash)
    }
}

impl From<&str> for PatchedDependency {
    fn from(hash: &str) -> Self {
        Self::Hash(hash.to_owned())
    }
}

#[cfg(test)]
mod tests;
