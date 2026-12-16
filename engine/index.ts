/** Browser entrypoint. Build tooling is separately exported from `yage/vite`. */
import "./schemas";
import "./style.css";

export { QuickStart, type QuickStartOptions } from "./game/QuickStart";
export { GameInstance, type GameInstanceOptions } from "./game/GameInstance";
export { GameModel, type ReadOnlyGameModel, type GameModelState } from "./game/GameModel";
export { isGamePaused, setGamePaused, toggleGamePaused, onGamePause, type PauseListener } from "./game/pause";
export { EntityFactory, type EntityDefinition, type FlexibleEntityDefinition } from "./entity/EntityFactory";
export { default as AssetLoader } from "./loader/AssetLoader";
export { InputManager, InputEventType, MappedKeys } from "./inputs/InputManager";
export { ComponentCategory } from "./constants/enums";

/** Fine-grained retained UI; authoring primitives are exported from `yage/ui/final`. */
export { UIFinal, type UIFinalOptions } from "./ui/final/runtime";

/** Optional 3D backend. Rapier 3D WASM initializes on demand. */
export { createGameModel3D, createReadyModel3D, attachRenderer3D, drawFrame3D } from "./game/GameModel3D";
export { ModelRunner } from "./game/ModelRunner";
export { ModelResources, Resource } from "./game/Resources";
export { AssetRequest } from "./schemas/assets/AssetRequest";
export { AssetSystem, assetsFor } from "./systems/assets/AssetSystem";
export * from "./schemas/physics3d/index";
export * from "./systems/physics3d/index";
export { Camera3D } from "./schemas/render3d/Camera3D";
export { Mesh3D } from "./schemas/render3d/Mesh3D";
export { Render3DSystem, type RenderBackend3D, type RenderItem3D } from "./systems/render3d/Render3DSystem";
export * from "./systems/actions/index";
export * from "./schemas/actions/index";
