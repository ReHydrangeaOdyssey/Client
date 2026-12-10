# オフライン版の確認事項

## Specifications `5b5a6d7` の残作業と検証状況

- Client が参照する GameAssets `2f9a292` には `scene/title.json` と `scene/loading.json` があります。`scene/scene_downloading.json`、`scene/edit_quest_formation.json`、`scene/quest_buttle.json`、`scene/gacha.json` は Git ツリーに見つかりません。初回準備Sceneの定義は配布ビルドと固定Build目録の必須項目で、この素材セットでの配布ビルド再生成には正式な定義の追加が必要です。
- Quest の画面結線には、戦闘フィールドの配置・レイヤー、固定 UI の業務 Action 対応、Skill エフェクトと SE の実素材対応が残っています。通常攻撃エフェクト、通常 Quest の番号指定 Voice、表示モデルは、入場準備で解決した素材を戦闘で再利用します。 [Quest 画面仕様](../../Specifications/design/client/quest_scene.md) [戦闘カメラ・モーション仕様](../../Specifications/design/client/quest_battle_camera_motion.md)
- 初回取得の中止・再開・部分利用、素材の読込みと配置の進捗、選択再試行、配置待ちの破棄は自動テストで確認しました。1万件・4万件の検証はメタデータの候補集計と一時停止が対象です。同規模の実ファイル配置、スマートフォン PWA の再起動、WebGL 描画、素材配置からタイトルまでの実機試験が残っています。 [ローディング仕様](../../Specifications/design/client/loading.md)
- Client `c1ba685` で、ネイティブの全ターゲット・全機能のテスト、Rustフォーマット検査、ネイティブとWASMのClippy、リリースWASMビルド、CIのJavaScriptテスト10スイート、WASMのQuest・PRNG・リプレイ契約、Pythonのローカル配信ツールテスト15件が通過しました。WASMのビルドとClippyには、対象環境をインストール済みのnightlyを使いました。Clientが固定参照するGameLogicは `c64fc6b` です。独立したGameLogicリポジトリの `95256a5` でもネイティブテストが通過しました。
- 9スライスは、ウィンドウ定義に拡縮後も角の寸法を保持する記述があり、生成処理には角を含む形状全体に拡縮を適用する記述があります。どちらを採用するか判断待ちです。 [Sceneアセット仕様](../../Specifications/design/client/scene_asset_manifest.md)

## PWA継続更新の確認事項

- OF-AUDIT-79～86 の個別判定を照合するため、ローカルの仕様ツリーにないオフライン受入試験台帳の配置先または対象コミットを確認したいです。 [受入台帳](../../Specifications/design/test/offline_acceptance_matrix.md)
- 更新用URLの同一Originリダイレクトで、Fetchの手動リダイレクト応答から転送先を検査できない場合の配信契約を確認したいです。対象の公開URLが直接応答する運用に固定できるか、許可された転送先を事前に確認できる配布方法を用意するかを指定してください。 [Web配布](../../Specifications/design/programming/client/web_delivery.md)

対象は Client と GameLogic のオフライン機能です。以下の確認事項には、以前の仕様差分を調査した際の記録を含みます。

- BGMを複数登録する本番Sceneについて、遷移時に選ぶ登録名と、同一Scene内で明示的に切り替える契機・登録名を確認したいです。 [シーン遷移仕様](../../Specifications/design/client/scene_transition.md)

## 今回の仕様差分で確認したい配布・受入情報

- 合成 CharacterID に対応した肩書用辞書について、`display_dictionary` のどの配布パスが肩書用か、および本番配布の固定コミットと検証値を確認したいです。 [Character CSV 仕様](../../Specifications/design/game/character_master_csv.md)
- OF-AUDIT-70～78 の受入台帳を確認したいです。ローカルの仕様リポジトリには参照先のファイルがありません。 [受入台帳](../../Specifications/design/test/offline_acceptance_matrix.md)

## 本番配備時に残る確認

| 項目 | 提示・確認してほしい情報 |
| --- | --- |
| キャラクター代替画像 | 本番採用する PNG の権利者表示と、公開目録に載せる最終配布バイト列。 |
| モデル・演出素材 | 同梱するモデルがある場合のみ、再配布可能な構造入力と既存の登録 ID。実データでの確認には、利用者供給モデルと採用済み Movement・Voice・SE の対応が必要。 |
| 同一 Origin 配信・数値 Master | 本番公開先での取得・照合を確認するため、対象 Origin と配布対象の固定コミットの指定。 |
| 常設オフラインガチャ | 聖王石・騎士ポイントの ID 0 の本番排出テーブルと、それぞれを含む固定 GameAssets コミット。 |

## 取り込みの受入項目

- テスト設計と追跡表が参照する OF-AUDIT-40～42 の項目が、`d4ee417` の受入台帳にありません。素材名照合と耐久取込の合否を台帳で確認するため、各IDの項目と判定条件を提示してほしいです。 [受入台帳](../../Specifications/design/test/offline_acceptance_matrix.md)
- `462b606` の追跡表が参照する OF-AUDIT-43～48 も受入台帳に見当たりません。直接配置、Writer 引継ぎ、限定修復の各受入項目と合否条件を確認したいです。 [受入台帳](../../Specifications/design/test/offline_acceptance_matrix.md)

## ホームからオフライン Quest を開く入口

- 確定済みの論理 Action を結線するため、タイトル・ホーム・クエスト選択・戦闘・結果の実 Scene JSON に対応する固定ボタン登録名、または確認済みの対応表を提示してください。 [Quest 画面仕様](../../Specifications/design/client/quest_scene.md)
- 条件付き遷移を使う本番ボタンについて、実 Scene の条件名と Controller が評価する条件を確認したいです。また、戦闘フィールドを接続する Scene のレイヤーと上位座標変換の指定を確認したいです。 [Scene 遷移仕様](../../Specifications/design/client/scene_transition.md) [戦闘カメラ・モーション仕様](../../Specifications/design/client/quest_battle_camera_motion.md)
- ブラウザーで起動から報酬受取まで確認するため、現行 Schema 2 の `game_assets_source.json`、タイトル・ホーム・クエストの Scene と Action 対応、Ability・Tactics CSV を含む合成配布一式を提示してほしいです。現在の `tests/test_assets` は `release_id` を持つ配布元情報と部分データのため、この検証に使う完全な目録と配布データの組合せを確認したいです。 [Web 配布仕様](../../Specifications/design/programming/client/web_delivery.md)

## Quest の計算用 Skill 補助データ

- 本番配布に使う `skill_quest_logic.json` の固定コミットと、対象 Skill ID ごとの固定威力補正可否・反応率を確認したいです。 [Skill CSV 仕様](../../Specifications/design/game/skill_master_csv.md)

## ローディング専用素材

- 本番配布で使用する8コマのローディング素材のパスを確認したいです。 [ローディング仕様](../../Specifications/design/client/loading.md)

## 最新差分の受入条件

- `e716db9` で参照する OF-AUDIT-65～69 の合格条件を確認したいです。参照先の受入台帳ファイルがローカルの仕様リポジトリにありません。 [テスト設計](../../Specifications/design/programming/test/test_design.md)

## 追撃の選択済み対象レコード

- 追撃が複製する「親攻撃の選択済み対象集合の先頭レコード」に、初版で bit6 を設定する条件を確認したいです。現行の対象選択には表示フラグがなく、通常HITの確定時に生成する振動フラグは複製元と区別されています。 [戦闘カメラ・モーション仕様](../../Specifications/design/client/quest_battle_camera_motion.md)

## 攻撃エフェクトの本番表示

- 戦闘Sceneでエフェクトを描画するレイヤーと配置の指定を確認したいです。論理名が同じExportJsonに配布先が複数ある場合は、初版で採用する配布先の指定も必要です。 [戦闘カメラ・モーション仕様](../../Specifications/design/client/quest_battle_camera_motion.md)
