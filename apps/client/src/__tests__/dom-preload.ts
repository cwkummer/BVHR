/**
 * Loaded once before any unit test (see `bunfig.toml`).
 *
 * react-dom decides once, when it is first loaded, whether a browser DOM exists, and a text field's `onChange` only
 * works if it does. The component tests install their fake DOM later (in `beforeAll`), after the imports, so without
 * this the first file to load react-dom would fix it as "no DOM" for every file. This loads react-dom while a DOM is
 * present, then takes that DOM away again, so every test file still starts with the globals it had before.
 */
import { Window } from "happy-dom";

const win = new Window({ url: "https://game.test/" });
Object.assign(globalThis, { window: win, document: win.document });
await import("react-dom/client");
// Nothing defined these before (this runs first), so removing them restores the earlier state.
Reflect.deleteProperty(globalThis, "window");
Reflect.deleteProperty(globalThis, "document");
