use super::PatchedDependency;

#[test]
fn scalar_and_patch_with_same_hash_are_equal() {
    assert_eq!(
        PatchedDependency::from("same-patch"),
        PatchedDependency::Patch {
            hash: "same-patch".to_owned(),
            path: Some("patches/package.patch".to_owned()),
        },
    );
}

#[test]
fn scalar_and_pathless_patch_with_same_hash_are_equal() {
    assert_eq!(
        PatchedDependency::from("same-patch"),
        PatchedDependency::Patch { hash: "same-patch".to_owned(), path: None },
    );
}

#[test]
fn patches_with_different_hashes_are_not_equal() {
    assert_ne!(
        PatchedDependency::from("first-patch"),
        PatchedDependency::Patch {
            hash: "second-patch".to_owned(),
            path: Some("patches/package.patch".to_owned()),
        },
    );
}

#[test]
fn patch_with_path_serializes_as_its_hash() {
    let patch = PatchedDependency::Patch {
        hash: "same-patch".to_owned(),
        path: Some("patches/package.patch".to_owned()),
    };

    assert_eq!(serde_json::to_string(&patch).expect("serialize patch"), r#""same-patch""#);
}
