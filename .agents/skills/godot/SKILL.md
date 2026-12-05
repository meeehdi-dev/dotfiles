---
name: godot
description: Godot 4.7 + GDScript workflow for agents. Headless runs with mandatory timeouts, reading logs instead of exit codes, the import/check/test loop, GDScript best practices, and safe .tscn/.tres editing. Use for any work on a Godot project (project.godot, .gd, .tscn, .tres, .gdshader, tests).
---

# Godot (4.7, GDScript)

Project specifics (commands, conventions, expected log noise) live in the repo's `AGENTS.md` / `README.md`. Read them first; they win over this file.

## 1. Every Godot process gets a timeout (hard rule)

A headless Godot process that never reaches `quit()` runs forever and blocks the agent. Never start one without a kill switch.

- Wrap every command in `timeout` (`/usr/bin/timeout` on recent macOS; `gtimeout` from coreutils otherwise):
  | Command | Timeout |
  |---|---|
  | One test script / small tool script | `timeout 120` |
  | Full suite (e.g. a `tests/run.gd` runner) | `timeout 180`, or 2-3× its documented time |
  | `--import` | `timeout 600` (don't kill imports early; a partial import is worse than waiting) |
  | Export | `timeout 900` |
- Also set the bash tool's own `timeout` a bit above the `timeout` value.
- Exit code `124` = killed by `timeout`. Treat it as a **hang to diagnose**, not a slow run: find the `await` or loop that never ends. Raise the limit only if the log shows steady progress.
- Always pass `--headless`. Never launch the editor (`-e`) or the game windowed unless the user asked. If a tool needs a window (screenshots), it still gets a `timeout`.
- **Windowed runs steal the user's focus** (macOS activates Godot on every launch; no flag disables it), and the user is usually working in another app meanwhile. So:
  - Only go windowed when the check needs real pixels or shader compilation (screenshots, `SHADER ERROR`). Logs, scene loading, viewport/aspect math and input all work headless.
  - Batch: make all the changes first, then **one** windowed run per check. Never loop tweak → relaunch, and never run several windowed runs back to back to try different resolutions; script them into a single run if you must.
  - Always pass `--windowed`: projects may default to fullscreen, which opens a new macOS Space.
  - `--resolution` does nothing under `--headless` (the window is 0×0). To test size-dependent logic headless, set `get_tree().root.size = Vector2i(1280, 800)` in the script, then await a frame.
- Every `extends SceneTree` script must end with `quit(code)` on **every** path, including early returns and errors. Without it the process idles forever (verified on 4.7.2).
- `--quit-after N` counts **frames**, not seconds. It's a backstop only, never the way a test ends.
- After a timeout, check for orphans: `pgrep -fl godot`. Kill only the headless processes you started (`pkill -f "godot --headless.*<your script>"`), never the user's editor.

### Deadlines inside tests
Any test that awaits must be able to fail instead of hang:

```gdscript
# Bounded wait for a signal: fail after 5 s instead of waiting forever.
var timer := get_tree().create_timer(5.0, true)  # true = runs while paused
var fired := [false]
thing.done.connect(func(): fired[0] = true, CONNECT_ONE_SHOT)
while not fired[0] and timer.time_left > 0.0:
	await get_tree().physics_frame
check(fired[0], "thing.done fired within 5 s")

# Bounded polling: cap frames, then assert.
for i in 300:
	if player.is_on_floor():
		break
	await get_tree().physics_frame
check(player.is_on_floor(), "player landed within 300 frames")
```

Never write `await some_signal` in a test when that signal might never fire. If the runner has a per-test deadline (erebus `tests/run.gd`), it's a last resort, not a substitute.

## 2. Read the log, not the exit code

Godot often exits `0` when things went wrong (all verified on 4.7.2):
- A script with a parse error: `SCRIPT ERROR: Parse Error`, then exit 0.
- `--check-only` with a parse error: exit 0.
- `push_error()`: exit 0.

So capture the output and check both of these:
1. Grep for `SCRIPT ERROR|Parse Error|ERROR:`. Compare against the expected noise the project documents (e.g. leaked RIDs at exit, first-import font errors). New errors count as failures.
2. The runner's **summary line** exists and is clean (e.g. `129 tests, 0 failed` / `659 checks, 0 failure(s)`). No summary line = the script never ran or died. That's a failure even with exit 0.

```sh
timeout 120 godot --headless --path . --script tests/foo_test.gd > /tmp/foo.log 2>&1; echo "exit $?"
grep -E 'SCRIPT ERROR|Parse Error|ERROR:|checks|failed|failure' /tmp/foo.log
```

- User args go after `--`: `godot --headless --path . --script t.gd -- --batch=1`. Without `--`, Godot eats them silently.

## 3. Verification loop

1. **Import** (`timeout 600 godot --headless --path . --import`) on a fresh checkout, after adding or renaming assets, or after adding, renaming or removing a `class_name`. `class_name` lookups come from `.godot/global_script_class_cache.cfg`; without an import you get false `Could not find type "X"` errors.
2. **Stale cache** (errors about old paths or classes that no longer exist, or "Identifier not declared" right after a rename): delete `.godot/` (gitignored, safe) and import again.
3. **Parse check** for a changed script: `timeout 60 godot --headless --path . --check-only --script res://path.gd`, then read the log. Scripts that use autoloads may report false errors in isolation; rely on the tests for those.
4. **Focused tests** for what you touched, then the **full suite** before you call it done.
5. No E2E or playtest automation unless explicitly asked. Say what still needs a human playtest.

## 4. Tests

- Use the project's **existing runner and style**. Don't add a framework.
- Don't add GUT or gdUnit4 without asking. For reference only:
  - **GUT**: GDScript addon, `extends GutTest`, doubles/stubs, parameterized tests, editor panel. CLI needs `-gexit` or it never exits.
  - **gdUnit4**: bigger framework with fluent asserts, mocks/spies and a scene runner that simulates input and frames. Needs `--ignoreHeadlessMode` headless. More tied to Godot versions.
- Tests must be deterministic: seed RNGs, release `Input` actions you pressed, free or `queue_free` what you add, and don't depend on wall-clock time except for deadlines.
- Input simulation (`Input.action_press`) works headless. Real window and focus events don't.
- Test logic and geometry, not pixels. Rendering is a dummy driver in `--headless`: no screenshots and no shader compile errors there.

## 5. GDScript best practices

- **Static typing everywhere**: `var speed: float = 200.0`, `:=` when the type is obvious, typed params and returns (`-> void`), `Array[Node2D]`, typed dictionaries (`Dictionary[String, int]`). Typed code is faster and catches errors at parse time.
- **Style guide order**: `class_name`, `extends`, docstring, signals, enums, constants, `@export`, public vars, `_private` vars, `@onready`, `_init`/`_ready`/other virtuals, public methods, private methods. snake_case files, funcs and vars; PascalCase classes and nodes; CONSTANT_CASE constants; past-tense signals (`health_changed`, `died`).
- **Node references**: `@onready var sprite: Sprite2D = $Sprite2D`. Use `%UniqueName` for deep or stable refs. Never `get_node` or `find_child` inside `_process` / `_physics_process`.
- **Signals up, calls down**: parents call methods on children; children emit signals. Use `signal.connect(callable)`, never string-based `connect("x", obj, "m")`.
- **Composition over inheritance**: small focused scenes and components, shallow `extends` chains.
- **Resources for data**: `@export`ed custom `Resource` classes in `.tres` for tunables and definitions. A `.tres` loaded twice is the **same instance**; `duplicate()` before mutating per-instance state.
- **Autoloads**: few, for truly global services (audio, save, input glyphs). Not a dumping ground for state.
- **`class_name` sparingly**: only for types referenced by name elsewhere. Every one is global and lives in the class cache.
- **Lifecycle**: `queue_free()`, not `free()`, for nodes in the tree. Check `is_instance_valid()` before touching refs that may be freed. Disconnect or one-shot connections to long-lived emitters.
- **Hot paths**: no allocations (new arrays, dicts, strings) per frame in `_process`. Use `_physics_process` for movement and physics, `_process` for visuals. Turn off processing when idle (`set_process(false)`).
- **Physics**: move `CharacterBody` with `velocity` + `move_and_slide()`. Use `AnimatableBody` for moving platforms. Collision layers and masks follow the project's documented table.
- **Await**: `await get_tree().physics_frame` / `process_frame` / `create_timer(t).timeout`. After every `await`, re-check `is_instance_valid(self)` / `is_inside_tree()` if the node can be freed meanwhile.
- **Errors**: `push_error` / `push_warning` with context, `assert()` for programmer invariants (stripped in release builds, so never put side effects in one).

## 6. Editing project files

- `.gd`, `.gdshader`, `project.godot`: edit freely, keep the existing formatting (tabs in GDScript).
- `.tscn` / `.tres` are text, but structured:
  - Keep `[ext_resource ... id="..."]` / `[sub_resource ... id="..."]` ids unique and consistent with their `ExtResource("id")` / `SubResource("id")` uses. Keep `load_steps` matching, or drop it (Godot recomputes it).
  - Don't invent `uid://` values. Omit `uid=` on new ext_resources (the path works) and let Godot fill it in on the next import or save.
  - Node `parent="..."` paths must match the tree. Prefer small targeted edits over rewriting whole scenes.
- Never hand-write `.import` or `.uid` files. Godot generates them; **commit** the generated `.uid` / `.import` next to their files. Moving or renaming a script means moving its `.uid` too.
- Never commit `.godot/`.
- After editing scenes, run the import or tests to make sure they still load (look for `Failed to load`, `Invalid` and `Parse Error` in the log).

## 7. Free assets (art, audio, fonts, models)

Our projects are **always non-commercial**. Any free asset whose license allows non-commercial use is fine, whether or not it also allows commercial use.

- **OK**: CC0 / public domain, CC BY, CC BY-SA, CC BY-NC, CC BY-NC-SA (3.0 or 4.0), SIL OFL (fonts), MIT/zlib/similar, Kenney and other "free for any use" packs, and site licenses that allow free non-commercial use in games.
- **Not OK**:
  - No license stated, or "all rights reserved".
  - **ND (NoDerivatives)** when we change the asset in any way (crop, recolor, normalize, loop, re-encode counts as a change).
  - "Personal use only" or "editorial only". These aren't the same as non-commercial; skip them or ask.
  - Ripped or extracted game assets, and assets whose terms forbid use in games or redistribution in a repo.
- **SA (ShareAlike)**: fine. Derivatives of the asset keep the same license.
- **Where to look**: Kenney (kenney.nl), OpenGameArt, itch.io free assets (read each page's license), Freesound (license is **per file**), Poly Haven / ambientCG (CC0), Quaternius (CC0), Google Fonts / OFL fonts, Incompetech and FreePD (music).
- Check the license **on the asset's own page** at download time, not on a list or aggregator. Prefer sources that ship a `License.txt`, and keep it next to the files.
- **Record every asset** in the project's credits file in the same change: path, title, author, license and version, source URL, and what you changed. erebus uses `assets/MANIFEST.md` + `assets/audio/CREDITS.md`; rearview uses `assets/*/CREDITS.md`, `ATTRIBUTION.md` and `README.md`. BY licenses need credit in the game's credits as well.
- Downloads are untrusted: put each one in its own new, empty directory, and only copy the asset files you need into `assets/`. Never run scripts that come with an asset pack.
