# オフライン版の未確定事項

確認した仕様は `88734be`。実装状況と検証結果は[実装状況](implementation-status.md)を参照してください。

## 仕様から判断できない事項

| 項目 | 確認したいこと |
| --- | --- |
| 9スライスの倍率 | [ウィンドウ定義](../../Specifications/design/client/scene_asset_manifest.md)では倍率適用後も四隅の寸法を保持し、同じ文書の生成処理では四隅を含む形状全体に倍率を適用します。どちらを正本とするか確認が必要です。 |
| Sceneのドラッグスクロール | ボタン取消の条件にはスクロール成立が含まれますが、ドラッグをスクロールとして確定する条件が未確定です。タップと区別する条件、および成立後に適用する変位を確認する必要があります。 [Scene Asset Manifest](../../Specifications/design/client/scene_asset_manifest.md) |
| Sceneイベント重複時の業務動作 | 同一Pointer操作の二重確定を拒否する規則は確定済みです。Scene定義上のイベントが重複して同じ業務処理に到達した場合に、どの単位で重複と判定し、どの結果を返すかは未確定です。 [Scene Asset Manifest](../../Specifications/design/client/scene_asset_manifest.md) |
| 元ゲーム由来の実素材・名称の供給 | 新規供給経路が未確定です。画像・音声・構造モデルやCharacterの正式名が既存の参照先にない場合に、どこから供給するかを確認する必要があります。 [基本方針](../../Specifications/design/project_policy.md) |
| 正式名の固定4ファイルの取込 | 基本方針ではClientによる利用者素材の取込を実装対象外としていますが、Character CSVの末尾では名称用の固定4ファイルの取込を維持するとしています。この4ファイルが取込廃止の例外か確認が必要です。既に存在する有効なファイルの参照と、欠落時のID表示は確定しています。 [基本方針](../../Specifications/design/project_policy.md) [Character CSV](../../Specifications/design/game/character_master_csv.md) |
| 旧保留素材と割当記録 | 通常キャッシュの対象は派生物と通常一時ファイルです。旧版が `cache/unknown_resource/` に残した素材本体と `assignments.json` の明示的な処理方法は確認できません。 [通常キャッシュ](../../Specifications/design/client/local_asset_storage.md#通常キャッシュクリア) |
| 更新URLのリダイレクト | 同一Originかつ許可Pathの検証が必要ですが、ブラウザーが転送先を公開しない応答を受けた場合の配信運用は未確定です。公開URLが直接応答する運用とするか、転送先を事前検証できる配布契約を設けるかを確認する必要があります。 [Web配布](../../Specifications/design/programming/client/web_delivery.md) |
| 肩書・BGMの追加採用 | 肩書を採用する場合の合成Character IDと配布辞書の対応、複数BGMから曲を明示選択する場合の登録名と切替条件のみ、追加判断が必要です。 [仕様の残確認事項](../../Specifications/design/programming/offline_remaining_issues.md) |
| 空の拡張子別辞書と準備判定 | 開発ツールの出力契約では該当素材がない拡張子にも `{}` を出力して10種を配布・検証します。Scene遷移仕様では空辞書を無効としています。検証済みの `{}` を、Sceneから参照されない拡張子でもBuild・辞書の適用やClientReadyを止める理由とするか確認が必要です。 [開発ツールの出力契約](../../Specifications/design/game/development_tool_output_contract.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |

## 本番データまたは受入資料で確認する事項

| 項目 | 確認したいこと |
| --- | --- |
| ガチャの実Buttonと確定コードの対応 | 正式な4コードと抽選条件は確定済みです。現行ClientはRegistry結線を使っています。Pointer確定後に正式コードを直接受理する経路へ切り替えるには、実SceneまたはButton実装で各コードを返す箇所と受渡し形式、ID 0の両排出テーブルを含む固定配布集合の確認が必要です。実登録名をコードと同一視せず、Scene JSONに独自属性を追加しません。 [ガチャ仕様](../../Specifications/specification/game/gacha.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| Questの画面と演出 | 実Sceneの固定ボタン・遷移・条件名と業務処理の対応、および条件の意味が必要です。編成保存・Quest開始・報酬受取のControllerとRegistry検証は実装済みですが、通常起動からRegistryを適用する呼び出しが未接続です。正式なButton返却コードまたは既存Controller宣言から対応を得る経路を確認し、実登録名を推測せずに接続する必要があります。戦闘フィールドと効果のレイヤー・座標変換、同名候補があるSkill効果・SE等の正式な参照も実データで確認します。 [Quest画面](../../Specifications/design/client/quest_scene.md) [Scene遷移](../../Specifications/design/client/scene_transition.md) |
| Quest・Formationの本番データ | Questの本番配布Pathと対象ID、Wave・敵・報酬の参照先、およびFormation CSVの実配布URL・レコード・SHA-256を照合する必要があります。 [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 独立辞書とBuildの互換性 | 独立辞書Manifestと10辞書の実配布物でSize・Raw SHA-256・Schemaを照合し、対象Buildとの互換性と、不一致時に旧Activeを保持する動作を確認する必要があります。 [配布世代](../../Specifications/design/programming/client/distribution_generations.md) |
| HCA再生の選定と実機確認 | デコーダーの採否に必要なiPhone Safari/WASMでの動作・メモリ使用量・ライセンス確認、鍵探索の参照Revision、および実HCAの復号・出力結果が必要です。 [未確定の外部入力](../../Specifications/design/programming/undecided.md) |
| 固定配布と実機 | 対象Origin、Build・独立辞書とGameAssetsの固定目録、初回準備・戦闘・ガチャの実Scene、数値MasterとSkill補助データ、正式な代替画像の配布バイト列と権利者表示。ローディング用スプライトの実Pathと、同梱モデルがある場合の明示登録宣言・構造入力も該当します。 [Web配布](../../Specifications/design/programming/client/web_delivery.md) [ローディング](../../Specifications/design/client/loading.md) |
| 受入台帳 | ローカルの仕様ツリーには参照先の `design/test/offline_acceptance_matrix.md` がありません。現行の受入IDと正式な判定条件を照合できる台帳の配置先を確認する必要があります。 [テスト設計](../../Specifications/design/programming/test/test_design.md) |

固定GameAssets `2f9a292` のGitツリーには、固定Buildの必須ファイル `scene/scene_downloading.json` がありません。Quest・ガチャの受入に必要な `scene/edit_quest_formation.json`、`scene/quest_buttle.json`、`scene/gacha.json`、`scene/unit_list.json`、`gacha/gacha_rare_0.json`、`gacha/gacha_normal_0.json` も見つかりませんでした。`scene/battle_quest.json` は存在しますが、戦闘Sceneの正式ファイル名は仕様で `quest_buttle.json` と確定しています。 `scene/title.json` と `fallback_assets/character.png` はファイル名を確認済みです。 [Web配布](../../Specifications/design/programming/client/web_delivery.md) [Quest画面](../../Specifications/design/client/quest_scene.md) [Scene遷移](../../Specifications/design/client/scene_transition.md)

[提供済みの部分Fixture](../tests/test_assets/README.md)を再確認しました。GameAssets目録の11ファイルのサイズ・SHA-256、6辞書のSHA-256、代替PNGの形式・寸法、WASMでのQuest ID 10・11の列挙は一致しました。WASMはAbility CSV、Skill計算JSON、Tactics CSVの欠落を検出しました。6辞書は空Objectで、Scene、固定Client目録、ガチャ排出JSONも含まれないため、初回起動やQuestからガチャまでの受入確認には完全なFixtureまたは固定配布集合が必要です。
