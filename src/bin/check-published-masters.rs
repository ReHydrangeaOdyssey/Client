use reorsg_client::assets::{game_assets, master_diagnostics, release_source};
use serde_json::json;
use std::{collections::BTreeMap, env, fs, path::Path, process::ExitCode};

fn check(root: &Path) -> Result<bool, Box<dyn std::error::Error>> {
    let source = serde_json::from_slice(&fs::read(root.join("game_assets_source.json"))?)?;
    let source = release_source::source(&source)?;
    let manifest =
        game_assets::manifest(&fs::read_to_string(root.join("game_assets_manifest.json"))?)?;
    let mut files = BTreeMap::new();
    for entry in &manifest.files {
        if master_diagnostics::MASTER_KINDS.contains(&entry.kind.as_str()) {
            let text = fs::read_to_string(root.join(&entry.path[2..]))?;
            files.insert(entry.path.clone(), text);
        }
    }
    let (duplicates, invalid_csv) = master_diagnostics::inspect(&manifest, &files);
    if duplicates.is_empty() && invalid_csv.is_empty() {
        return Ok(true);
    }
    if duplicates.is_empty() {
        eprintln!("マスターデータのCSV構文が不正です。");
    } else {
        eprintln!("マスターデータに重複IDがあります。");
    }
    eprintln!(
        "{}",
        json!({"code":if duplicates.is_empty() {"invalid_csv"} else {"duplicate_id"},
            "commit_sha":source["commit_sha"], "groups":duplicates, "invalidCsv":invalid_csv})
    );
    Ok(false)
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let Some(root) = args.next().filter(|_| args.next().is_none()) else {
        eprintln!("公開データの出力フォルダーを1つ指定してください。");
        return ExitCode::FAILURE;
    };
    match check(Path::new(&root)) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!(
                "公開するマスターデータを検証できませんでした。[PUBLISHED_MASTER_VALIDATION_FAILED] {error}"
            );
            ExitCode::FAILURE
        }
    }
}
