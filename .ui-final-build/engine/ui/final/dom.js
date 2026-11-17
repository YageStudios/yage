/** Composed-tree helpers shared by retained views, native controls and HTML islands. */
export function composedParent(element) {
    if (element.assignedSlot)
        return element.assignedSlot;
    if (element.parentElement)
        return element.parentElement;
    const root = element.getRootNode();
    return "host" in root ? root.host : null;
}
export function composedContains(parent, child) {
    let current = child;
    while (current) {
        if (current === parent || parent.contains(current))
            return true;
        const root = current.getRootNode();
        current = "host" in root ? root.host : null;
    }
    return false;
}
export function composedClosest(element, selector) {
    let current = element;
    while (current) {
        if (current.matches(selector))
            return current;
        current = composedParent(current);
    }
    return null;
}
export function deepActiveElement(document) {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement)
        element = element.shadowRoot.activeElement;
    return element;
}
export function eventElement(event) {
    const path = event.composedPath?.() ?? [];
    const target = path.find(item => !!item && "nodeType" in item && item.nodeType === 1) ?? event.target;
    return target && "nodeType" in target && target.nodeType === 1 ? target : null;
}
/** Stable rendered-tree ordering even when compareDocumentPosition would return DISCONNECTED. */
export function composedOrder(a, b) {
    if (a === b)
        return 0;
    const path = (element) => {
        const result = [];
        for (let node = element; node; node = composedParent(node))
            result.unshift(node);
        return result;
    };
    const aa = path(a), bb = path(b);
    let index = 0;
    while (index < aa.length && index < bb.length && aa[index] === bb[index])
        index++;
    if (index === aa.length)
        return -1;
    if (index === bb.length)
        return 1;
    return aa[index].compareDocumentPosition(bb[index]) & 4 ? -1 : 1;
}
// Native .click() preserves checkbox/form default behavior. Carry controller ownership through
// its synchronous event dispatch without pretending MouseEvent.detail is a player number.
let nativePlayer;
export function eventPlayer(event) {
    const detail = event.detail;
    return nativePlayer ?? (detail && typeof detail === "object" ? detail.player ?? 0 : 0);
}
export function withInputPlayer(player, fn) {
    const previous = nativePlayer;
    nativePlayer = player;
    try {
        return fn();
    }
    finally {
        nativePlayer = previous;
    }
}
//# sourceMappingURL=dom.js.map