
# YAGE (Yet Another Game Engine)

YAGE is a fast, data-driven 2D and 3D game engine built on top of an Entity Component System (ECS). It focuses on seamless multiplayer capabilities, robust physics, and ease of use through data-driven entity and UI definitions.

## Features

- **Entity Component System (ECS):** Powered by [`minecs`](https://github.com/yagestudios/minecs), providing high-performance, data-oriented game logic.
- **Rendering:** Built with **PixiJS**, supporting Sprites, Spritesheets, Spine animations, and custom graphics.
- **Physics:** Use Rapier2D, [Rapier3D](docs/3d.md), or both in one model. The 3D module loads on demand and accepts a game-supplied renderer.
- **Multiplayer Ready:** Write game logic once and run it in singleplayer, local co-op, or online multiplayer (via **Socket.io** or **PeerJS**). Includes a robust frame-syncing and replay system.
- **Tiled Map Support:** Load maps created in [Tiled](https://www.mapeditor.org/), with full support for both Orthogonal and Isometric perspectives, complete with collision extraction and dynamic Z-sorting.
- **Pathfinding:** Built-in fast 2D pathfinding using `l1-path-finder`.
- **Data-Driven Entities:** Define your entities, components, and assets completely in `JSON5`.
- **UI Final:** Scene-owned retained UI with fine-grained signals, CSS layouts, validated declarative assets, keyed/virtualized lists, native controls and player-aware focus. Legacy UI/HBS systems remain available during migration.
- **Input Management:** Out-of-the-box support for Keyboard, Mouse, Gamepad, and on-screen Touch Controls (joysticks, buttons).

---

## UI Final

```ts
import { UIFinal, signal, Column, Text, Button } from "yage/ui/final";
const ui = new UIFinal();
const count = signal(0);
ui.mount(Column({ style: { padding: 24, gap: 12 } },
  Text(() => `Equipment selected: ${count.get()}`),
  Button({ on: { activate: () => { count.update(value => value + 1); } } }, "Select")
));
// Dispose when the owning screen ends: ui.dispose().
// Scenes can use this.mountUIFinal(...) for owned presentation ticking/teardown.
```

[Specification](docs/ui-final/UI_FINAL_SPEC.md) · [Migration](docs/ui-final/MIGRATION.md) · [Validation](docs/ui-final/VALIDATION.md)

`npm run test:ui-final` runs the isolated tests. `npm run test:ui-final:browser` runs Chromium interaction tests. `npm run demo:ui-final:offline` generates `.ui-final-build/ui-final-demo.html`, a standalone responsive equipment showcase without remote assets. The normal examples app also exposes `ui-final`.

This backend uses browser CSS, text and native editing; it does not claim a native console or 3D UI renderer. Existing UI screens are migrated explicitly rather than broken by a silent format replacement.

---

## Tech Stack

- **TypeScript** - Core language.
- **Minecs** - Entity Component System.
- **Pixi.js** - WebGL 2D Rendering.
- **Rapier2D and Rapier3D** - Deterministic physics engines.
- **PeerJS / Socket.io** - Networking.
- **Vite** - Build tool and dev server.

---

## Quick Start

### Developing the engine and a separate game

Use Node 22.13+ (22.x) or Node 24+. In the engine, run `npm ci` and `npm link`.
In the separate Vite game, run `npm ci`, `npm link yage`, and `npm run dev`.
The accompanying sibling `example/` project is a complete source-level example
with no external art requirements.

```ts
// Game's vite.config.ts
import { defineConfig } from "vite";
import { yage } from "yage/vite";
export default defineConfig({ plugins: [yage()] });
```

```jsonc
// Game's tsconfig.json
{ "extends": "yage/tsconfig.source.json", "include": ["src", "vite.config.ts"] }
```

The engine-owned plugin uses package source exports, shares the ECS/Pixi runtimes,
handles JSON5, and reloads the page after engine source changes. No vendoring,
path aliases or engine build watcher is needed for this development loop.

Enable `yage({ hotReload: true })` to apply game system and entity-template
updates at the next frame while preserving the running world. Existing entity
fields update only while they still match the previous defaults. See
[game hot reload](docs/linked-development.md#game-hot-reload) for supported edits.

See [linked development](docs/linked-development.md) for peer versions, package
exports, build/typecheck separation and packed-consumer validation. Engine library
builds are `npm run build`; semantic checks are `npm run typecheck`.

New systems carry colocated `*.gc.test.ts` allocation gates. Run `npm run test:gc`, or use the packaged `yage-test-gc` command in a consuming game, with `expectZeroGC` from `yage/testing/gc`. See [zero-GC testing](docs/zero-gc-testing.md) for fixtures, diagnostics and measurement limits.

Run `npm run check` for the complete non-browser check: TypeScript, Vitest, zero-GC system tests,
the separate Node tooling and UI Final suites, save API, local operating helpers,
peer-join and IndexedDB durability coverage gates, then the package build and package export/declaration checks.
Use Node 24 or newer for the save-server process tests. The save API suite opens local sockets; run this command where loopback connections are allowed.

Browser acceptance runs separately with `npm run test:e2e -- --run`,
`npm run test:ui-final:browser`, `npm run test:ui-final:html` and
`npm run test:ui-final:flap-render`. These commands require Chromium; see the
individual test scripts for browser path overrides.

### Running Examples

YAGE comes with several examples demonstrating its features (Networking, UI, Map loading, etc.).

```bash
npm run examples
```
Navigate to `http://localhost:5173` to see the examples list.

### Basic Game Setup

You can bootstrap a game quickly using the `QuickStart` helper:

```typescript
import "yage/schemas/index";
import "yage/console/preload";
import { QuickStart } from "yage/game/QuickStart";
import { EntityFactory } from "yage/entity/EntityFactory";
import AssetLoader from "yage/loader/AssetLoader";
import { InputManager } from "yage/inputs/InputManager";
import { PlayerInput } from "yage/schemas/core/PlayerInput";
import type { GameModel } from "yage/game/GameModel";

QuickStart({
  gameName: "MyGame",
  roomId: "Room1",
  connection: "SINGLEPLAYER", // Or "SOCKET", "PEER", "COOP", "REPLAY"
  
  onPlayerJoin: (gameModel: GameModel, playerId: string) => {
    // Generate a player entity using the EntityFactory
    const player = EntityFactory.getInstance().generateEntity(gameModel, "player");

    // Setup player input
    const playerInput = gameModel.getTypedUnsafe(PlayerInput, player);
    playerInput.keyMap = InputManager.buildKeyMap();
    playerInput.pid = playerId;

    return player;
  },

  preload: async () => {
    // Load custom systems
    await import("./systems");
    
    // Load entity definitions (JSON5)
    const entityDefinitions = (await import("./entities")).default;
    EntityFactory.configureEntityFactory(entityDefinitions);

    // Start loading assets
    await AssetLoader.getInstance().load();
  },
});
```

---

## Architecture

### Entity Factory (JSON5)

Entities are defined in `.json5` files. The `EntityFactory` automatically registers these definitions, injects components, and loads associated assets (sprites, sounds, ui, maps).

The definitions themselves live in a pure core, `yage/entity/definitions` (inheritance, `rand:`/`randint:`/`enum:`/`rgb:` value mapping, dependency ordering, a non-singleton `EntityDefinitionRegistry` and `compile(name)` spawners). It loads no assets and holds no global state, so workers and lean worlds use it directly; `EntityFactory` wraps it for `GameModel`.

JSON5 entity files import the same way in Web Workers: `yage()` adds its JSON5 transform to `worker.plugins` (keeping any worker plugins you list, and skipping it if you already list `yageJson5()`). Dev servers and vitest need nothing extra. Use `worker: { format: "es" }` when a worker code-splits.

Lean worlds register only the components and systems you list instead of everything loaded: `const Chunk = leanWorldType({ systems: [MoveSystem], components: [Extra] })` from `yage/world/lean` (the components each system queries are added for you), then `Chunk.create()` and `Chunk.deserialize(bytes)`. A streaming `ChunkModule` takes the same type as `world` so loaded chunks come back lean. `yage/game/LeanGameModel` wraps a lean world in GameModel-style accessors (`createLeanGameModel({ world, roomId })`, `step`/`stepDraw`/`run`, `paused`) for scenes that bring their own systems; neither imports `yage/systems`, physics or the entity factory.

To spawn many entities alike, `addEntities(world, count, [Pos, { schema: Life, data: { role: 2 } }])` from `yage/world/spawn` validates the data once, fills each column per run of ids and joins queries per entity (about 9x faster than addComponent per component for flat numeric schemas); a compiled definition's `spawnMany(world, count, ctx?, each?)` uses it. Systems' `init` hooks see the whole entity. Non-numeric fields, delta-tracked worlds and dynamic values fall back to addComponent.

A pause menu calls `setGamePaused(true)` (`yage/game/pause`, also exported from `yage`): GameInstance's loop and `LeanGameModel.step` hold, and the audio runtime's GameAudio pauses until `setGamePaused(false)`. `gameModel.paused` remains the connection's per-room flag.

```json5
// player.json5
{
  type: "Player",
  name: "PlayerEntity",
  components:[
    "PlayerInput",
    "PlayerMovement",
    {
      type: "PixiSprite",
      imageKey: "hero",
      scale: 0.5
    },
    {
      type: "RigidCircle",
      collisionCategory: "enum:CollisionCategoryEnum.ALLY",
      collisionMask: ["enum:CollisionCategoryEnum.ALL"],
      mass: 100,
    },
    "Transform",
    {
      type: "Locomotion",
      speed: 15,
    },
  ],
  assets:[
    { type: "image", key: "hero", url: "hero.png" }
  ]
}
```

### Multiplayer & Networking

YAGE uses **delay-based deterministic lockstep**. Game state is tied to frames, and each client's inputs are scheduled a fixed number of frames into the future (the input delay) so every peer has the input before the simulation reaches that frame. There is **no rollback**: if an input has not arrived in time, the simulation stalls until it does.

- The input delay defaults to 8 frames and adapts to the measured RTT (`ceil(RTT/2 / frameTime) + 1`, clamped), so LAN games get roughly 2 frames of delay instead of the default. Pass an explicit `frameOffset` in the connection options to pin it per game, and `adaptiveInputDelay: false` to disable adaptation.
- Sim code must stay deterministic. Sim systems are linted against `Math.random`, `Date.now`, `performance.now`, and the transcendental `Math.*` functions; use the seeded `gameModel.rand` and the deterministic implementations in `yage/utils/deterministicMath` instead.
- Each client hashes its full simulation state every ~60 frames and attaches the hash to an outgoing frame; when a peer's hash for a frame differs from the local one, YAGE logs a desync report with both hashes and a local state snapshot.

Supported connection types:
- **`SINGLEPLAYER`**: Local loop, no networking.
- **`PEER`**: WebRTC P2P multiplayer via `PeerJS`.
- **`SOCKET`**: Client-Server multiplayer via `Socket.io` (a reference backend is provided in `server/`).
- **`COOP`**: Local multiplayer using multiple input devices (e.g., keyboard + multiple gamepads).
- **`REPLAY`**: Play back a recorded session perfectly using a serialized frame stack.

### UI System

The UI system allows you to build interfaces using Handlebars (`.hbs`) combined with custom XML-like tags (`<Box>`, `<Text>`, `<Button>`, `<Grid>`, `<Image>`, `<TextInput>`). The UI automatically data-binds to your ECS game state.

```handlebars
<!-- ShopGrid.hbs -->
<Box width="100%" height="100%" y="top" x="left">
  <Grid items="{{ items }}" width="100%" height="100%" gap="5px">
    <Button focusable="true" onclick="selectItem">
      <Image imageKey="{{ data.imageKey }}" />
      <Text>{{ name }}</Text>
    </Button>
  </Grid>
</Box>
```

UI is updated cleanly based on component changes (e.g., mapping UI updates tightly in ECS Systems).

### Map Loading & Pathfinding

YAGE supports `.json` exports from Tiled. Maps can be Orthogonal or Isometric.

- **Collision Generation:** YAGE automatically traces Object layers and Tile boundaries to generate Rapier2D static colliders (Polygons, Rectangles, Ellipses).
- **Pathfinding:** Built-in translation of map grids to `l1-path-finder` for instantaneous A* navigation.
- **Triggers:** Maps support object triggers natively (e.g., `SPAWN`, `CAMERABOUNDARY`, `TELEPORT`, and complex condition-based triggers like `KILLSTATS` and `TIME`).

---

## Directory Structure

```
├── engine/                  # Core Engine Code
│   ├── achievements/        # Local indexedDB-backed achievement system
│   ├── camera/              # Camera systems (Self, Entity follow)
│   ├── connection/          # Network adapters (Peer, Socket, Coop, Replay)
│   ├── console/             # In-game dev console & flags overlay
│   ├── entity/              # EntityFactory and asset loading definitions
│   ├── game/                # Game loop (Ticker), GameModel, Scene management
│   ├── inputs/              # Keyboard, Gamepad, Touch, Mouse, Player Event queues
│   ├── loader/              # Asset loading (Pixi, Spine, Sounds, Tiled, UI)
│   ├── persist/             # IndexedDB wrapper for game saves / state
│   ├── schemas/             # Minecs Component Schema Definitions
│   ├── systems/             # Minecs Game Systems (Physics, Render, Map, Triggers)
│   ├── ui/                  # UI Engine (DOM and Canvas overlays, Templating)
│   └── utils/               # Math, Vectors, Pathfinding, Spatial Hashing, Springs
├── examples/                # Showcase Games & Examples
│   ├── ball/                # Basic singleplayer example
│   ├── map/                 # Tiled Map & Isometric loading example
│   ├── peer/                # PeerJS Multiplayer example
│   ├── socket/              # Socket.io Multiplayer example
│   ├── uimap/               # UI data-binding and layout example
│   └── reball/              # Replay & History debugging example
└── server/                  # Basic Socket.io backend server for multiplayer
```

---

## Controls & Dev Console

Press `/` or `>` in-game to open the **Developer Console**. You can toggle various debug flags:
- `DEBUG`: Show collision bounds, spatial hashes, debug overlays.
- `PHYSICS`: Render Rapier2D physics wireframes via `PhysicsDrawPixiSystem`.
- `PERFORMANCE_LOGS`: Show real-time frame timings per ECS system.
- `RELOAD`: Hot reload the game instance.

---

## License

This project is licensed under the NO-AI Attribution-NonCommercial-ShareAlike 4.0 International License.

*The Covered Software and any modifications made to it may not be used for the purpose of training or improving machine learning algorithms, including but not limited to artificial intelligence, natural language processing, or data mining.*

The local family save service is documented in [the workstation runbook](docs/local-save-server.md).
