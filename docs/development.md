# 開発・検証・配布

## 前提

- Rust、`wasm32-unknown-unknown`ターゲット、Node.js、Python 3を使用する。
- [GameLogic・vgmstream・GameAssets](../.gitmodules)はサブモジュール。GameAssetsは`assets/`に配置し、それぞれgitlinkが指すcommitを用意する。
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

Scene入力はGameAssetsサブモジュールの`assets/scene/`を使う。取得にはGameAssetsへのアクセス権が必要。

```sh
git submodule update --init -- assets
python tools/build.py
```

HTTPSで認証できず、GitHubのSSH認証を設定済みの場合は、一度の取得だけをSSHへ切り替えられる。`.gitmodules`のURLは変更しない。

```sh
git -c "url.git@github.com:.insteadOf=https://github.com/" submodule update --init -- assets
```

`assets/`直下がGameAssetsのリポジトリルートであり、`scene/`・`data/`・`dict/`・`quest/`を含む。ClientのビルドはこのうちSceneを取り込む。数値Masterや辞書をサブモジュール化だけで`dist/`へ自動コピーするものではない。素材を更新する場合はGameAssets側でcommitし、そのcommitをClientのサブモジュール参照へ反映する。`scene_index.json`はビルド時に`dist/assets/scene/`へ生成し、サブモジュールへ書き込まない。

WASM検証CIは実素材を使用しないため、GameLogicとvgmstreamだけを取得する。GameAssetsの取得権限は配布ビルド環境で用意する。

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

### 192.168.0.0/24の端末から開く

先に配布ビルドを実行する。HTTPSサーバーは生成済みの`dist/`を配信するだけで、ソースの変更反映・ビルド・assetsのコピーは行わない。

配信PCのLAN側IPv4アドレスが`192.168.0.10`の場合は、次のように起動する。`--host`は実際のPCのアドレスに置き換える。`192.168.0.0/24`は許可する接続元の範囲であり、PC自身のアドレスではない。

```powershell
python tools/serve_https.py --mode lan --host 192.168.0.10 --lan-network 192.168.0.0/24 --cert C:\certs\server.crt --key C:\certs\server.key
```

同じLANの端末で`https://192.168.0.10:8443/`を開く。証明書にはアクセス先IPに対応するSANが必要で、各接続端末で信頼されているものを使用する。証明書・秘密鍵は`dist/`外へ置く。Windows Firewallで、指定した接続元範囲からTCP 8443への受信を許可する。ポートは`--port`で変更できる。

`--directory`を省略するとClient直下の`dist/`を配信する。素材の入力ディレクトリを指定する引数ではない。サーバー起動時にも配信元と接続先URLを表示する。

Windowsでは[test/serve_https_lan.bat](../test/serve_https_lan.bat)を実行し、PCのIPと許可範囲を対話入力してもよい。繰り返し使う場合は環境変数で指定できる。

```powershell
$env:REORSG_LAN_HOST = "192.168.0.10"
$env:REORSG_LAN_NETWORK = "192.168.0.0/24"
.\test\serve_https_lan.bat --cert C:\certs\server.crt --key C:\certs\server.key
```

証明書引数を省略した場合の既定値は、localが`.env/dev-local/server.crt`・`server.key`、lanが`.env/server.crt`・`server.key`。秘密鍵や認証情報をcommitしない。引数一覧と起動例は`python tools/serve_https.py --help`でも確認できる。

## ドキュメントの更新

機能の実装・接続・制限が変わったら[実装状況](implementation-status.md)を更新する。READMEはリンク集として保ち、詳細手順はこのファイルへ記載する。
