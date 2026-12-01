# Java, Kotlin, And Android Bug Review Notes

Use this when reviewing Java, Kotlin, Android, JVM library, or Kotlin coroutine code. These notes refine the core `code-review` skill; they do not add style, architecture, security, or performance-only scope.

## Runtime Boundaries

- Android code runs on every API level from `minSdk` up. Read `minSdk` and the `Build.VERSION.SDK_INT` checks on the path before deciding which levels reach a call. `@SuppressLint("NewApi")` and `@TargetApi` silence lint; they add no runtime check.
- The JVM loads classes lazily. A type that is missing at runtime fails with `NoClassDefFoundError`, `NoSuchMethodError`, or another `LinkageError` when its class is first loaded or the call is first linked. That can be far from the guarded call, for example when a field, interface, or lambda target uses the type.
- `compileOnly` and optional dependencies may be absent at runtime, or older than the version compiled against. A class-presence check proves the class exists, not that a newer method or type does.
- Threading is part of an API's contract. Views, `WebView`, and many framework callbacks belong to one thread. The thread a callback runs on can depend on the API level and the overload, so read the docs for the level the code runs on.
- An Android app can run in several processes. `Application.onCreate` runs in each, and a service in its own `android:process` starts without the main process's setup.
- Kotlin null safety ends at Java boundaries. Platform types, reflection, deserialized objects, and `lateinit` properties can still be null or uninitialized at runtime.

## High-Signal Patterns

| Pattern | Bug Shape | Safer Shape |
|---------|-----------|-------------|
| Missing version guard | A method, overload, class, or interface needs a higher API level than `minSdk` and is reached without an `SDK_INT` check, so older devices crash. | Guard with `SDK_INT` and keep newer-API types in a class that is loaded only behind the guard. |
| API-level behavior change | The same call returns different data, uses a different default, or calls back on a different thread on older levels, and the code assumes the newer behavior. | Handle each level the code supports, or raise the guard. |
| Old optional dependency | A class-presence check passes, then the code calls a method or type that only newer versions of the dependency have. | Catch `LinkageError` around the optional call, or check for the specific member. |
| Unpaired register and unregister | `bindService`, `registerReceiver`, network callbacks, listeners, or observers have an error, timeout, or close path that skips the matching unbind, or unbinds twice and throws `IllegalArgumentException`. | Pair each register with exactly one unregister on every exit path, and track bound state atomically. |
| Leaked descriptors and closeables | `ParcelFileDescriptor`, `Cursor`, streams, HTTP response bodies, or sockets stay open on early return, exception, timeout, or when ownership was never handed off. | Use try-with-resources or `use`, and close in the path where the handoff fails. |
| Work after lifecycle end | A posted or delayed task runs after `onStop`, `onDestroy`, or `close` and attaches a listener to a destroyed `Window`, touches a destroyed `WebView`, or restarts stopped work. | Recheck current state on the thread that does the work. |
| Retained Android objects | A static, singleton, or process-lifetime field holds an `Activity`, `View`, `Window`, or non-application `Context` past destruction on a reachable path. | Hold the application context or a weak reference, and clear it on every teardown path. |
| Blocked main thread | `Future.get`, `await`, `sleep`, binder calls, disk, or network run on the main thread, or under a lock that main-thread code also takes. Waiting on a callback that is delivered to the waiting thread deadlocks. | Move the wait off the main thread and release locks before IPC. |
| Wrong clock | Wall-clock time (`currentTimeMillis`, `Date`, `Instant.now()`) drives a timeout, deadline, or duration, so clock changes shorten or stretch it. On Android, `elapsedRealtime` counts deep sleep and `uptimeMillis` does not, so swapping them changes hang and timeout results after the device sleeps. | Use a monotonic clock that matches whether sleep should count. For related timestamps, read the wall clock once and add monotonic offsets. |
| Lost executor failures | A `Future` from `submit` is never read, so its exception vanishes. A periodic task stops repeating after one throw. `shutdownNow` drops queued tasks, including cleanup the caller relies on. | Handle errors inside the task, read the future, or run required cleanup inline when the task cannot run. |
| Swallowed interrupt | `InterruptedException` is caught without restoring the interrupt flag or exiting, so the caller's cancellation is lost. | Call `Thread.currentThread().interrupt()` or rethrow. |
| Cancellation as failure | `catch (e: Exception)`, `catch (e: Throwable)`, or `runCatching` around a suspend call catches `CancellationException`, so normal cancellation is reported or handled as an error and the coroutine keeps running. | Rethrow `CancellationException`, or catch only the specific failures. |
| Unsafe shared state | Plain fields are written on one thread and read on another, for example during init and close, or a check-then-act on a concurrent map races. | Use `volatile`, atomics, a lock, or atomic map operations. |
| Docs that contradict code | Javadoc or KDoc on a published API promises nullability, thread, units, defaults, or thrown exceptions that the code does not deliver, and callers rely on the doc. | Fix the side that is wrong. |

## False-Positive Controls

- A caller's `SDK_INT` check, `@RequiresApi` on a method whose callers are all guarded, or a `minSdk` at or above the required level makes a call safe. AndroidX `*Compat` helpers already guard internally.
- D8 and R8 desugaring backport some Java APIs, such as lambdas, try-with-resources, and `java.time` with core library desugaring. Check the build config before reporting a missing Java API.
- try-with-resources and Kotlin `use` close on every path. A descriptor passed to `detachFd` or adopted by another owner no longer needs closing.
- A discarded `Future` is safe when the task handles all of its own failures.
- A wall-clock value is safe when it is only recorded or sent as a timestamp, never subtracted or compared as a deadline.
- Code is not on the main thread unless the path proves it. Check `@WorkerThread`, the executor, and callers.
- Catching `CancellationException` first and rethrowing it, or calling `ensureActive()`, keeps cancellation intact.
- Doc findings need a published API and a caller that would break by following the doc. Wording, typos, and missing docs are not findings.

## Minimal Examples

**Report: missing version guard**

```java
// minSdk 24
connectivityManager.registerDefaultNetworkCallback(callback, handler);
```

The `Handler` overload is API 26, so API 24 and 25 devices crash with `NoSuchMethodError`.

**Report: bind leaked on a failure path**

```java
if (!context.bindService(intent, connection, Context.BIND_AUTO_CREATE)) {
  return false;
}
if (!configureService()) {
  return false;
}
```

When configuration fails, the connection stays bound and keeps the service process alive for the app's lifetime.

**Report: cancellation treated as failure**

```kotlin
try {
  upload(file)
} catch (e: Exception) {
  markFailed(file)
}
```

When the scope is cancelled, `upload` throws `CancellationException`, so a normal shutdown marks the file failed.

**Do not report: guarded overload**

```java
if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
  connectivityManager.registerDefaultNetworkCallback(callback, handler);
} else {
  connectivityManager.registerDefaultNetworkCallback(callback);
}
```

The API 26 overload only runs on API 26 and higher.
