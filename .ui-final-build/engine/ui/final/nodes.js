export function h(type, props = {}, ...children) {
    return { kind: "element", type, props, children, key: props.key };
}
export function text(value, key) { return { kind: "text", value, key }; }
export function dynamic(render, key) { return { kind: "dynamic", render, key }; }
export function when(condition, then, otherwise = () => null, key) {
    return dynamic(() => {
        // Kept separate from child rendering: this tracks only values actually read in the chosen branch.
        const result = typeof condition === "function" ? condition() : typeof condition === "object" ? condition.get() : condition;
        return result ? then() : otherwise();
    }, key);
}
export function each(items, itemKey, render, key) {
    return { kind: "each", items, itemKey, render, key };
}
export function virtualList(options) { return { kind: "virtual", ...options }; }
// Components remain ordinary TypeScript functions. No hooks, compiler, JSX transform, or global current view.
export const Panel = (props = {}, ...children) => h("panel", props, ...children);
export const Row = (props = {}, ...children) => h("row", props, ...children);
export const Column = (props = {}, ...children) => h("column", props, ...children);
export const Grid = (props = {}, ...children) => h("grid", props, ...children);
export const Text = (value, props = {}) => h("text", { ...props, text: value });
export const Button = (props = {}, ...children) => h("button", props, ...children);
export const TextInput = (props = {}) => h("input", props);
export const TextArea = (props = {}) => h("textarea", props);
export const Image = (props) => h("image", props);
export const Progress = (props) => h("progress", props);
export const Slider = (props) => h("slider", props);
export const Toggle = (props) => h("toggle", props);
export const ScrollView = (props = {}, ...children) => h("scroll", props, ...children);
//# sourceMappingURL=nodes.js.map