# 実装状況

## 実装済みの機能・基盤

- Rust/WASMとJavaScriptの接続、Scene JSONの検証・遷移・入力・表示処理、WebGL描画。
- plistのSprite、ExportJsonのAnimation、Widget Animationを扱う描画部品。
- ExportJsonのボーン・Widgetの解析、参照検証、補間、親子変換、描画順・透明度計算はRustで処理する。JSは画像ハンドルと計算結果を結び付ける。
- HCA／ADXのRust音声デコード、WorkerとWeb Audioの接続、USMの分離・映像再生部品。ADXはNativeとWASMで合成入力のPCM・リセット・不正入力を検証する。
- USMのコンテナ・UTFメタデータ・VP9/H.264パケット解析とマスク解除はRustで処理する。Blobの部分読み取りとWebCodecsはJSで接続し、合成入力で境界を検証する。
- 静的配布物のハッシュ・サイズ検証、Service Workerのキャッシュ、OPFSへの保存。すべての候補を検証した後に配布物を確定する。
- 固定Releaseの期待値取得、Clientの同一Originからの管理データ取得・検証・候補保存と、Character・Skill・Ability・Formation等の入力解析。データ本体の他Originへの取得・リダイレクトは拒否する。
- ビルド時は明示した目録と入力のHash・Sizeを照合し、管理データだけを同梱する。Scene・表示対応辞書・代替画像も候補検証で扱う。SceneはClientの保存済み配布物との一致も確認する。
- 配布マニフェスト・AssetDictionary・素材参照先の検証、GameAssets候補と編成Masterの保持はRustで行う。JSは取得・ハッシュ計算・保存などブラウザーAPIを接続する。
- Quest定義・編成・Checkpointの型と検証、ローカル保存部品、カメラ・移動・ヒット表示・前景時計のプレゼンテーション処理。
- Questの座標・当たり判定・カメラ・移動・表示時計と要求世代の管理はRustで実行する。JSはWASMへの接続を担当し、既存の表示契約テストで挙動を検証する。
- Quest結果・報酬・残高Revision・再開可否・編成編集Revisionの判定はRustで処理する。JSはIndexedDBの原子的な保存とOPFSの書込・読戻し、Web Locksの保持を担当する。
- Quest Voiceの番号共有・有効行動での初期化・会話・カットイン・死亡・クリア対象・待機時計をRustで管理する。ブラウザー側は辞書での音源解決、表示完了通知、音声再生、Scene取消と前景復帰を接続する。
- タイトルのデータ削除画面で、区分選択・対象確認・削除・未完了分の再試行を行える。削除計画と経済変更はRust、耐久記録・排他・OPFS読戻しはブラウザー側で処理する。削除世代で古い保存を拒否し、履歴を削除しても報酬の付与済みRunを保持する。
- PublicAPI用のProtobuf Codec、Session、認可フロー、古い非同期応答の破棄、騎士団戦購読のクライアント部品。起動時のServerRuntimeはGuestで、自動通信を開始しない。
- 認証Sessionの状態・Token・principal epochと10進IDの検証はRustで管理する。JS側はAbortControllerと変更通知の接続を担当する。
- RPCの認証・更新・購読ポリシーと、画面キャッシュ・要求世代・更新結果・再同期・操作履歴はRustで管理する。未確定の更新結果を再同期だけで成功扱いにはしない。
- Sceneのアフィン変換・表示領域・画像UV・nine-slice計算はRustで処理する。ブラウザーの画像ハンドルと描画APIはJSで接続する。
- Protobuf購読ストリームのvarint長・メモリ上限・分割フレームの復元はRustで処理する。JS側はReadableStreamの読取・キャンセル・ロック解放を担当する。
- GameLogicをサブモジュールで共有し、共通のQuest・PRNG・ダメージ契約FixtureをWASMでも実行する。
- 音声のPCM処理・再生枠・キャッシュ判定、動画の表示時刻とキュー判定、Sceneの表示状態・入力状態、静的JSON検証をRustで処理する。JSはブラウザーのI/O・描画・メディアAPIを接続する。
- Tactics公開CSVのコード・複合効果・参照IDを検証する。QuestのSkill枠はUFのみの編成にも対応し、専用条件IDを要求しない。
- Masterの新しい段階値と種類別配布パスを検証する。Skillの必須段階が未指定なら取込を拒否する。
- Quest内の敵データをQuestごとに保持し、必須項目・数値・Waveからの参照を検証する。解決不能な敵Skill参照はQuest別のblockerとして保持する。
- Formationの種類別配布パスとTacticsの明示段階値を検証する。plistのTexture方式は省略可能とし、外部画像候補の衝突を拒否する。
- Scene素材辞書は`assets/dict/`以下から読み、空の辞書も受理する。
- ローカルテストではHTTPSサーバーから`assets`サブモジュールの辞書・素材を直接参照する。辞書の許可Path検証と公開対象制限を維持する。
- Quest保存・再開時に新しい行動順情報とf32_bitsのHPを検証する。旧Schema 4の不足フィールドを補完しない。
- 被弾間隔の反転選択、次回更新でのタイマー満了処理、モーションロックとbit3の表示延期判定をRustで処理する。
- エフェクトの元フレーム数から被弾遅延を取得する。通常再生の長さ補完とは分離し、遅延取得時の負数・非整数を拒否する。
- 表示要求APIで待機選択、パネル待機、被弾・死亡・復活・Skill終了を扱う。要求IDとモーション通知の番号で古い完了通知を拒否し、HPの確定値は変更しない。
- 通常走行と退場走行の座標補間・遅延・完了をRustで管理する。非表示中は停止し、通常走行の完了時に待機と表示占有を復元する。
- 起動失敗はScene・WebGLに依存しないHTML画面で原因Pathと再試行・再ダウンロード・再読込を案内する。失敗した表示のリソースと購読を解放する。
- 配布用ビルド、HTTPS開発サーバー、ライセンス同梱、WASMサイズと依存方向を含むCI検査。

## 未実装・未接続の機能と制限

- 固定Releaseの実公開目録・CORS・実データとの結合は未検証。Release由来の辞書6種の取得・世代確定、管理データのActive切替とQuest接続は未完了。ビルドのHash一致を内容の意味検証や配布権限の確認の代わりにはしない。静的配布は既存の`distribution.json`経路であり、`static_manifest.json`形式への統一は残る。

- 表示状態APIと走行は合成入力で検証済み。実Questの行動・パネルイベントとの接続、描画側へのモーション要求・SE通知の適用、エフェクト選択元の対応、実素材での確認は残る。走行開始遅延は呼出側から表示用入力として受け取り、戦闘PRNGは使用しない。

- 暫定のサブモジュール直接参照は端末素材取込の代替テスト経路。Release辞書の世代管理・通常／復旧画面の素材取込Controllerは未接続で、HTMLの取込操作は無効として理由を表示する。素材取込・上書き・ロールバックの完了を表すものではない。

- Voiceの表示境界は合成入力で検証している。実Quest進行との結合には以下の戦闘Runtime接続が必要。表示用Skillの供給元とSkillID対応、特殊Questの入力が未確定の経路は接続していない。Skillデータの欠落をVoice未設定として補完しない。
- データ削除の経済区分は初期化済みの正常な正本を必要とする。取込素材は辞書で許可されたPathと固定4件の名称JSONが対象で、collection ID対応辞書の取込経路は未接続。実ブラウザー・実素材を用いた結合検証は未実施。

- GameAssetsから実行可能なQuest戦闘Runtimeまでの接続は未完了。[GameAssetsの検証処理](../web/data/game-assets.js)は候補を保持したうえで`unsupported`を返す。入力解析や表示部品の存在は、Questを最後までプレイできることを意味しない。
- 戦闘用Master変換、敵Skill参照・報酬定義の不足は[参照検証](../src/assets/game_assets.rs)でblockerとして扱う。Tacticsの入力・Character参照は検証するが、オンライン用戦闘変換はQuestの開始条件に含めない。敵Goldは入力値を保持する段階で、戦闘結果からの集計・付与への接続は未実装。
- [GameLogic](../GameLogic/)の未対応Skill等に依存する経路にも制限がある。
- 異なる静的配布Versionへの更新は[配布処理](../web/data/distribution.js)で拒否し、既存の保存データを保持する。GameAssetsの世代別保存とは別の制限。
- 常設ガチャの入力不備はQuestとは別に保持し、個別の準備状態を返す。初期残高・BP 0の初期所持SnapshotはRustで生成する。IndexedDBへの初回原子的確定、OPFS同期、抽選の永続化接続は未完了。未初期化状態への報酬書込みは拒否する。
- 暗号化ADXなど、音声・映像処理には非対応形式がある。ブラウザー側の機能対応も必要であり、全形式・実素材での再生検証済みではない。
- 騎士団戦の購読部品はあるが、PublicAPI／GameServer側の未接続機能を含むオンライン対戦全体の結合検証は未完了。

## 主なソース

- [Rustの公開入口](../src/lib.rs)、[入力データ](../src/assets/)、[Quest](../src/quest/)
- [WASM境界](../src/platform/)、[表示計算](../src/presentation/)、[共通シリアライズ](../src/serialization/)
- [Web起動入口](../web/app.js)、[Scene](../web/scene/)、[描画](../web/graphics/)
- [通信](../web/api/)、[データ管理](../web/data/)、[Quest表示・保存](../web/quest/)
- [音声](../web/audio/)、[動画](../web/video/)、[共通I/O](../web/shared/)

実装の変更時にこの一覧を更新してください。実装済みの部品と、実ブラウザー・実サービスでの結合検証完了を区別します。
