import { computed, signal } from "./reactive.js";
import { LruMap } from "../../utils/lru.js";
/** Latest request wins; aborted/stale completions never commit into a live or disposed screen. */
export class Resource {
    constructor(scope) {
        this.cell = signal({ status: "idle" });
        this.state = this.cell;
        this.generation = 0;
        this.dead = false;
        scope?.add(() => this.dispose());
    }
    async load(loader, keepPrevious = true) {
        if (this.dead)
            throw new Error("UIF_RESOURCE_DISPOSED");
        this.controller?.abort();
        const generation = ++this.generation;
        const controller = this.controller = new AbortController();
        const value = keepPrevious ? this.cell.peek().value : undefined;
        this.cell.set({ status: "pending", value });
        try {
            const next = await loader(controller.signal);
            if (!this.dead && generation === this.generation && !controller.signal.aborted)
                this.cell.set({ status: "ready", value: next });
        }
        catch (error) {
            if (!this.dead && generation === this.generation && !controller.signal.aborted)
                this.cell.set({ status: "error", error, value });
        }
        return this.cell.peek();
    }
    cancel() {
        this.generation++;
        this.controller?.abort();
        this.controller = undefined;
        if (!this.dead)
            this.cell.set({ status: "idle", value: this.cell.peek().value });
    }
    dispose() { if (this.dead)
        return; this.dead = true; this.generation++; this.controller?.abort(); }
}
/** Named placeholders and Intl cardinal plural rules; intentionally not an ICU MessageFormat parser. */
export class I18n {
    constructor(fallback, catalogs, scope, onMissing) {
        this.fallback = fallback;
        this.onMissing = onMissing;
        this.revision = signal(0);
        this.catalogs = new Map();
        this.plurals = new Map();
        this.numbers = new LruMap(64);
        this.localeCell = signal(fallback);
        this.locale = this.localeCell;
        for (const [locale, catalog] of Object.entries(catalogs))
            this.register(locale, catalog);
        if (!this.catalogs.has(fallback))
            throw new Error("UIF_LOCALE: fallback catalog is required");
        this.direction = computed(() => { this.revision.get(); return this.catalogs.get(this.localeCell.get()).direction; }, Object.is, scope);
        scope?.add(() => this.dispose());
    }
    register(locale, catalog) {
        // Let the platform validate the locale before accepting it.
        new Intl.PluralRules(locale);
        if (!["ltr", "rtl"].includes(catalog.direction))
            throw new Error("UIF_LOCALE: explicit catalog direction is required");
        for (const [key, message] of Object.entries(catalog.messages)) {
            if (typeof message !== "string" && (!message || typeof message.other !== "string"))
                throw new Error(`UIF_MESSAGE: ${key} requires an 'other' plural form`);
        }
        this.catalogs.set(locale, catalog);
        this.revision.update(value => value + 1);
    }
    setLocale(locale) {
        if (!this.catalogs.has(locale))
            throw new Error(`UIF_LOCALE: catalog not registered: ${locale}`);
        this.localeCell.set(locale);
    }
    t(key, params = {}) {
        this.revision.get();
        const locale = this.localeCell.get();
        let resolvedLocale = locale;
        const lookup = (locale) => { const messages = this.catalogs.get(locale)?.messages; return messages && Object.prototype.hasOwnProperty.call(messages, key) ? messages[key] : undefined; };
        let message = lookup(locale);
        if (message === undefined) {
            message = lookup(this.fallback);
            resolvedLocale = this.fallback;
        }
        if (message === undefined) {
            this.onMissing?.(key, locale);
            return `[${key}]`;
        }
        if (typeof message !== "string") {
            const count = params.count;
            if (typeof count !== "number" || !Number.isFinite(count))
                throw new Error(`UIF_MESSAGE: ${key} needs a finite numeric count`);
            let plural = this.plurals.get(resolvedLocale);
            if (!plural)
                this.plurals.set(resolvedLocale, plural = new Intl.PluralRules(resolvedLocale));
            message = message[plural.select(count)] ?? message.other;
        }
        return message.replace(/\{([A-Za-z_][\w]*)\}/g, (token, name) => Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : token);
    }
    number(value, options = {}) {
        const locale = this.localeCell.get();
        const key = `${locale}:${JSON.stringify(Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b))))}`;
        let formatter = this.numbers.get(key);
        if (!formatter) {
            this.numbers.set(key, formatter = new Intl.NumberFormat(locale, options));
        }
        return formatter.format(value);
    }
    dispose() { this.direction.dispose(); this.numbers.clear(); this.plurals.clear(); this.catalogs.clear(); }
}
/** Presentation-to-simulation boundary. Drain at the game's authoritative input point, never directly from the DOM. */
export class CommandQueue {
    constructor(capacity = 1024, maxPayloadBytes = 16384) {
        this.capacity = capacity;
        this.maxPayloadBytes = maxPayloadBytes;
        this.commands = [];
        this.sequence = 0;
        this.draining = false;
        if (!Number.isInteger(capacity) || capacity <= 0 || !Number.isInteger(maxPayloadBytes) || maxPayloadBytes <= 0)
            throw new Error("UIF_COMMAND_LIMIT: limits must be positive integers");
    }
    get size() { return this.commands.length; }
    enqueue(player, type, payload = null) {
        if (!Number.isInteger(player) || player < 0 || !/^[A-Za-z][\w:.-]{0,127}$/.test(type))
            throw new Error("UIF_COMMAND: invalid player or command name");
        if (this.commands.length >= this.capacity)
            throw new Error("UIF_COMMAND_OVERFLOW: command queue is full");
        const seen = new Set();
        let nodes = 0;
        const copyValue = (value, depth) => {
            if (++nodes > 10000 || depth > 64)
                throw new Error("UIF_COMMAND_PAYLOAD: complexity limit exceeded");
            if (value === null || typeof value === "string" || typeof value === "boolean")
                return value;
            if (typeof value === "number" && Number.isFinite(value))
                return value;
            if (!value || typeof value !== "object" || seen.has(value) || Object.getOwnPropertySymbols(value).length)
                throw new Error("UIF_COMMAND_PAYLOAD: expected acyclic JSON data");
            const array = Array.isArray(value);
            if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
                throw new Error("UIF_COMMAND_PAYLOAD: expected plain data objects");
            seen.add(value);
            const descriptors = Object.getOwnPropertyDescriptors(value);
            const result = array ? [] : {};
            if (array && Object.keys(value).length !== value.length)
                throw new Error("UIF_COMMAND_PAYLOAD: sparse arrays or extra array properties are forbidden");
            for (const [key, descriptor] of Object.entries(descriptors)) {
                if (array && key === "length")
                    continue;
                if (descriptor.get || descriptor.set || !descriptor.enumerable || ["__proto__", "constructor", "prototype"].includes(key) || array && !/^(0|[1-9][0-9]*)$/.test(key))
                    throw new Error("UIF_COMMAND_PAYLOAD: accessors, reserved keys and non-data properties are forbidden");
                result[key] = copyValue(descriptor.value, depth + 1);
            }
            seen.delete(value);
            return Object.freeze(result);
        };
        const copy = copyValue(payload, 0);
        const encoded = JSON.stringify(copy);
        if (new TextEncoder().encode(encoded).length > this.maxPayloadBytes)
            throw new Error("UIF_COMMAND_PAYLOAD: byte limit exceeded");
        const command = Object.freeze({ sequence: ++this.sequence, player, type, payload: copy });
        this.commands.push(command);
        return command;
    }
    drain(consume, limit = this.commands.length) {
        if (!Number.isInteger(limit) || limit < 0)
            throw new Error("UIF_COMMAND_LIMIT: expected non-negative integer");
        if (this.draining)
            throw new Error("UIF_COMMAND_REENTRANT: drain cannot be nested");
        const count = Math.min(limit, this.commands.length);
        this.draining = true;
        try {
            // Failed commands remain at the head; commands enqueued by a handler wait until the next drain.
            for (let index = 0; index < count; index++) {
                consume(this.commands[0]);
                this.commands.shift();
            }
            return count;
        }
        finally {
            this.draining = false;
        }
    }
    clear() {
        if (this.draining)
            throw new Error("UIF_COMMAND_REENTRANT: cannot clear during drain");
        this.commands = [];
    }
}
//# sourceMappingURL=services.js.map