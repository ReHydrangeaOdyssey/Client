# 開発・検証・配布

## 前提

- Rust、`wasm32-unknown-unknown`ターゲット、Node.js、Python 3を使用する。
- [GameLogic](../.gitmodules)とvgmstreamはサブモジュール。gitlinkが指すcommitを用意する。
- wasm-bindgen CLIは[Cargo.lock](../Cargo.lock)の`wasm-bindgen`と同じバージョンを使う。
- 以下のコマンドはリポジトリルートで実行する。offlineコマンドは未取得の依存をダウンロードしないため、不足時は失敗する。

## 検証

```sh
cargo test --offline --locked --all-targets --all-features
cargo build --offline --locked
cargo clippy --offline --locked --all-targets --all-features -- -D warnings
cargo fmt --check
```

WASMの共有契約Fixtureは次で実行する。

```sh
cargo build --offline --locked --target wasm32-unknown-unknown --features contract-tests
wasm-bindgen --target nodejs --no-typescript --out-dir target/contract-wasm target/wasm32-unknown-unknown/debug/reorsg_client.wasm
node --input-type=commonjs -e "require('node:fs').writeFileSync('target/contract-wasm/package.json', JSON.stringify({type:'commonjs'}))"
node tests/core-wasm.cjs target/contract-wasm/reorsg_client.js
node --test tests/server-controller.test.mjs tests/quest-presentation.test.mjs tests/protobuf-stream.test.mjs tests/video.test.mjs tests/animation.test.mjs tests/api-policy.test.mjs tests/scene-runtime.test.mjs tests/audio.test.mjs
```

JavaScriptの接続層テストも生成済みWASMを使用するため、上記のWASM生成後に実行する。認証状態の代替JavaScript実装は使用しない。

CIでの検査・キャッシュ・WASMサイズ制限は[workflow](../.github/workflows/wasm-size.yml)を参照。

## 配布ビルド

[tools/build.py](../tools/build.py)はScene入力を確認し、WASM・Webファイル・LICENSE・配布マニフェストを`dist/`へ生成する。Webのディレクトリ構造を保持し、既存の古い出力は自動削除しない。配布対象は生成されたマニフェストで管理する。

```sh
python tools/build.py --scenes /path/to/scenes --entry title
```

`--scenes`には仕様に適合する実際のScene JSON群を指定し、`--entry`にはその中のScene名を指定する。省略時は`assets/scene`と`title`を使用する。API設定とGameAssets設定は、それぞれ`--api-config`、`--game-assets-config`で指定できる。入力検証や配布ビルドの成功は、ゲーム全体の実装完了を意味しない。

## HTTPSでの確認

[tools/serve_https.py](../tools/serve_https.py)で生成済みの`dist/`を配信する。証明書と秘密鍵は配信ディレクトリの外へ用意する。

```sh
python tools/serve_https.py --mode local --cert /path/to/server.crt --key /path/to/server.key
```

LAN公開には`--mode lan`、`--host`、`--lan-network`を明示する。補助スクリプトは[test/](../test/)にある。秘密鍵や認証情報をcommitしない。

## ドキュメントの更新

機能の実装・接続・制限が変わったら[実装状況](implementation-status.md)を更新する。READMEはリンク集として保ち、詳細手順はこのファイルへ記載する。
