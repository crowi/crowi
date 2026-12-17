# apps/apple の Swift の書き方

`apps/apple` (iOS アプリ) を書く・直す・レビューするときだけ読む。

## 書く前に版を確かめる

- `swift --version` と、Package の `swift-tools-version` を確かめる。Swift 6.2 の前提 (呼び出し側の actor で動く `nonisolated async` など) は 6.2 未満では成り立たないので、確かめた版に合わせて書く。

## 型

- struct と enum を既定にする。class は、同一性・共有・継承が要るときだけ使う。
- 互いに排他な状態は、複数の Bool や optional に分けず、1 つの enum にする。
- 新しい観測対象の型は `@Observable` で書く。既存の `ObservableObject` は、その型を触るついでに移す。

## 並行処理

- main actor で同期的に書くところから始める。async/await → 重い処理だけ別の executor → actor の順に、測ってから進める。
- `Task.detached` は使わない。
- データ競合は「共有をやめる → Sendable な値型にする → actor に閉じ込める」の順で直す。`@unchecked Sendable` と `nonisolated(unsafe)` は最後の手段で、使うなら理由をコメントに書く (レビューで必ず見る)。
- actor の中で、`await` をまたいで「確かめてから変える」をしない (待っている間に状態が変わる)。状態の変更は同期のメソッドに置く。
- 構造化された並行処理 (`async let`・task group) を使う。重い処理の前に自分でキャンセルを確かめ、並列の数には上限を付ける。
- continuation は、どの経路でもちょうど 1 回 resume する。

## テストとログ

- 新しいテストは Swift Testing (`import Testing`) で書く。XCTest は UI の自動テストと性能の計測にだけ使う。
- ログは `print` ではなく `Logger` に出す。

## 版を上げる移行

- target ごとに「新しいコンパイラで build → 厳密な並行性チェック → 警告を直す → Swift 6 mode」の順で進める。
- リファクタは移行と別の commit にする。
