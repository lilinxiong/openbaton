# `JetBrains/Kotlin_QA`（47 条全量）Code Review 改写筛选清单

数据来源：[JetBrains/Kotlin_QA](https://huggingface.co/datasets/JetBrains/Kotlin_QA)（Apache 2.0，共 47 条，原始文件见 [raw_47.json](raw_47.json)）。

筛选标准：能否改写成**可编译通过、但在真实工程 Code Review 中极具价值的缺陷/优化题**，同时区分“深挖题（deep/moderate）”与“显性题（obvious）”。

---

## A 级：强烈推荐改写为 Code Review 深挖题（9 条）

这 9 条全部都是**能通过编译、甚至容易骗过初级审查者**的真实 Kotlin 工程坑：

| Row | 主题 | 建议难度 | 建议严重度 | 归类 | Code Review 核心考点与改写方向 |
| :---: | :--- | :---: | :---: | :--- | :--- |
| **#24** | `scope.async` 吞掉 `CoroutineExceptionHandler` | `deep` | `high` | `concurrency_lifecycle` | 顶层用 `async` 时，子 `launch` 抛出的异常会被封装进 `Deferred`，**不会触发** `CoroutineExceptionHandler`；若调用方不 `await()` 异常会被静默吞掉 |
| **#22** | `try-catch` 包裹 `launch {}` 捕获不到异常 | `deep` | `high` | `concurrency_lifecycle` | `try { launch { throw ... } } catch (...)` 无法捕获协程内抛出的异常（结构化并发异常沿 Job 树传播），需要改到协程体内部或使用 `CoroutineExceptionHandler` / `supervisorScope` |
| **#45** | Compose `LaunchedEffect(Unit)` 导致状态过期 | `deep` | `high` | `concurrency_lifecycle` | `LaunchedEffect(Unit) { image = getImage(userId) }` 在 `userId` 参数变更重组时**不会重新触发**，头像永远停留在旧用户；key 应为 `LaunchedEffect(userId)` |
| **#03** | `data class` + `by` 委托 `Set` 破坏 `equals` 对称性 | `deep` | `high` | `correctness` | `data class WrappedSet(private val items: Set<Int>) : Set<Int> by items` 会导致 `pureSet == wrappedSet` 为 `true` 而 `wrappedSet == pureSet` 为 `false`，违反 `Set` 契约且在 HashMap/Set 中引发诡异 bug |
| **#05** | 嵌套 DSL 缺少 `@DslMarker` 导致外层属性被误覆盖 | `moderate` | `medium` | `api_architecture` | 嵌套 DSL 中内层接收者没有 `name` 属性时，会静默修改外层 `Node.name`；应给 DSL 接收者加上 `@DslMarker` 注解防止作用域泄漏 |
| **#35** | 冷流 `Flow` 忘记调用终止操作符 `collect()` | `moderate` | `high` | `correctness` | `flowOf(...).take(5).onEach { ... }` 缺少 `.collect()` / `.launchIn(scope)`，整条流永远不会执行，属于典型的静默逻辑失效 |
| **#31** | 滥用 `GlobalScope.launch` | `obvious` / `moderate` | `high` | `concurrency_lifecycle` | `GlobalScope` 脱离结构化并发，容易造成内存/任务泄漏和取消失控，应绑定业务组件生命周期的 `CoroutineScope` |
| **#09** | 循环里 `catch(CancellationException)` 误吞协程取消 | `deep` | `high` | `concurrency_lifecycle` | 试图靠捕获 `CancellationException` 来中断 `delay` 并继续循环会破坏协程取消机制（正确做法是用 `Channel` + `select`） |
| **#46** | 长链式集合操作未转 `Sequence` 导致多余分配 | `moderate` | `medium` | `performance` | `sentence.split(" ").filter { ... }.map { ... }.take(4)` 每一步都创建中间 `List`，在高频路径/大集合下应先 `.asSequence()` 再 `.toList()` |

---

## B 级：可选改写为“显而易见 / 惯用法”浅层 Review 题（5 条）

适合用来测试模型对基础代码整洁度、Kotlin 惯用法的把控（建议标为 `obvious` + `low`/`nit`，控制占比以免稀释深挖题权重）：

| Row | 主题 | 建议难度 | 建议严重度 | 考点 |
| :---: | :--- | :---: | :---: | :--- |
| **#14** | `var x = mutableListOf(...)` 未重新赋值 | `obvious` | `nit` | 仅修改集合内容未重新指向变量，应使用 `val` |
| **#30** | 手写 `reduce`/`fold` 求最大值与求和 | `obvious` | `low` | 可直接用标准库 `maxOrNull()` 和 `sum()`，避免空集合分支冗余 |
| **#17** | 手动创建/返回 `StringBuilder` | `obvious` | `nit` | 可用 `StringBuilder().apply(builderAction).toString()` 简化 |
| **#06** | 冗长的数值区间 `if-else` 判断 | `obvious` | `nit` | 可改用 `when (x)` + `in 0..<10_000` 区间写法 |
| **#32** | 重复引用同一对象设置多个属性 | `obvious` | `nit` | 可用 `.apply { ... }` 作用域函数消除重复 |

---

## C 级：不建议用于 Code Review 测试集（33 条）

以下条目属于**非 Code Review 场景**，建议直接过滤：

- **语法编译错误 / 编译器直接拦截（无需人工 Review）**：`#08`（super 构造函数访问 `this`）、`#12`（带接收者 lambda 语法错）、`#13`（同一泛型接口多次不同类型委托）、`#16`（泛型类型擦除 `is R` 缺 `inline/reified`）、`#38`（`count { 'r' }` 不编译）。
- **基础语法问答 / 写代码题 / 补全题**：`#01`、`#02`、`#04`、`#07`、`#11`、`#15`、`#18`、`#19`、`#20`、`#21`、`#23`、`#25`、`#26`、`#27`、`#28`、`#29`、`#33`、`#37`、`#40`、`#41`、`#42`、`#43`、`#44`。
- **基础设施 / 依赖选型 / 测试概念问答**：`#00`（K8s shutdown hook）、`#10`（`StandardTestDispatcher` 线程说明）、`#34`（Ktor Swagger 依赖）、`#36`（Docker `jlink` 瘦身）、`#39`（Spring Boot JDK 推荐）。
