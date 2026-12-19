/**
 * Obsidian's DOM extensions, re-implemented for jsdom.
 *
 * Obsidian patches `Node` / `Element` / `HTMLElement` / `DocumentFragment` with
 * helpers (`createEl`, `createDiv`, `addClass`, `empty`, `setText`, …) and puts
 * `createEl` / `createDiv` / `createSpan` / `createSvg` / `createFragment` on the
 * global object. Production UI code (modals, the settings tab, `src/dom.ts`) is
 * written against them, so without these shims none of it can run under Jest.
 *
 * Semantics follow `obsidian.d.ts` (the `DomElementInfo` options object, the
 * string shorthand for `cls`, `prepend`, `parent`, the creation callback).
 * `installObsidianDomShims()` is idempotent and is called from `tests/setup.ts`,
 * so every suite gets them; it never overwrites a method jsdom already defines.
 */

/** Options accepted by `createEl` & co. — mirrors Obsidian's `DomElementInfo`. */
export interface MockDomElementInfo {
    cls?: string | string[];
    text?: string | DocumentFragment;
    attr?: Record<string, string | number | boolean | null | undefined>;
    title?: string;
    parent?: Node;
    value?: string;
    type?: string;
    prepend?: boolean;
    placeholder?: string;
    href?: string;
}

type ElementInfo = MockDomElementInfo | string | undefined;
type Callback<T> = ((el: T) => void) | undefined;

const SVG_NS = 'http://www.w3.org/2000/svg';
const INSTALLED = Symbol.for('ytc.obsidianDomShims');

/** Split `cls` the way Obsidian accepts it: a string (space-separated) or an array. */
function classList(cls: string | string[] | undefined): string[] {
    const parts = Array.isArray(cls) ? cls : (cls ?? '').split(/\s+/);
    return parts.flatMap(part => part.split(/\s+/)).filter(Boolean);
}

function applyInfo(el: Element, raw: ElementInfo): MockDomElementInfo {
    const info: MockDomElementInfo = typeof raw === 'string' ? { cls: raw } : (raw ?? {});
    const classes = classList(info.cls);
    if (classes.length > 0) el.classList.add(...classes);
    if (info.text !== undefined) {
        if (typeof info.text === 'string') el.textContent = info.text;
        else el.appendChild(info.text);
    }
    if (info.attr) {
        for (const [name, value] of Object.entries(info.attr)) {
            if (value === null || value === undefined) el.removeAttribute(name);
            else el.setAttribute(name, String(value));
        }
    }
    if (info.title !== undefined) el.setAttribute('title', info.title);
    if (info.type !== undefined) el.setAttribute('type', info.type);
    if (info.placeholder !== undefined) el.setAttribute('placeholder', info.placeholder);
    if (info.href !== undefined) el.setAttribute('href', info.href);
    if (info.value !== undefined) {
        if ('value' in el) (el as HTMLInputElement).value = info.value;
        else el.setAttribute('value', info.value);
    }
    return info;
}

function attach(parent: Node | undefined, child: Element, prepend: boolean | undefined): void {
    if (!parent) return;
    if (prepend) parent.insertBefore(child, parent.firstChild);
    else parent.appendChild(child);
}

function makeEl<T extends Element>(
    create: () => T,
    parent: Node | undefined,
    raw: ElementInfo,
    callback: Callback<T>,
): T {
    const el = create();
    const info = applyInfo(el, raw);
    attach(info.parent ?? parent, el, info.prepend);
    callback?.(el);
    return el;
}

/** Add `name` unless the target (or anything it inherits from) already has it — never shadow jsdom. */
function define(target: object, name: string, value: unknown): void {
    if (name in target) return;
    Object.defineProperty(target, name, { value, configurable: true, writable: true, enumerable: false });
}

export function installObsidianDomShims(win: Window & typeof globalThis = window): void {
    const g = win as unknown as Record<string | symbol, unknown>;
    if (g[INSTALLED]) return;
    g[INSTALLED] = true;

    const doc = win.document;

    // ── Node ────────────────────────────────────────────────────────────────
    const nodeMethods: Record<string, unknown> = {
        empty(this: Node): void {
            while (this.firstChild) this.removeChild(this.firstChild);
        },
        detach(this: Node): void {
            this.parentNode?.removeChild(this);
        },
        appendText(this: Node, text: string): void {
            this.appendChild(doc.createTextNode(text));
        },
        instanceOf(this: Node, type: new (...args: never[]) => unknown): boolean {
            return this instanceof type;
        },
        createEl(this: Node, tag: string, info?: ElementInfo, callback?: Callback<HTMLElement>): HTMLElement {
            return makeEl(() => doc.createElement(tag), this, info, callback);
        },
        createDiv(this: Node, info?: ElementInfo, callback?: Callback<HTMLDivElement>): HTMLDivElement {
            return makeEl(() => doc.createElement('div'), this, info, callback);
        },
        createSpan(this: Node, info?: ElementInfo, callback?: Callback<HTMLSpanElement>): HTMLSpanElement {
            return makeEl(() => doc.createElement('span'), this, info, callback);
        },
        createSvg(this: Node, tag: string, info?: ElementInfo, callback?: Callback<SVGElement>): SVGElement {
            return makeEl(() => doc.createElementNS(SVG_NS, tag) as SVGElement, this, info, callback);
        },
    };
    for (const [name, fn] of Object.entries(nodeMethods)) define(win.Node.prototype, name, fn);

    // ── Element ─────────────────────────────────────────────────────────────
    const elementMethods: Record<string, unknown> = {
        getText(this: Element): string {
            return this.textContent ?? '';
        },
        setText(this: Element, value: string | DocumentFragment): void {
            if (typeof value === 'string') {
                this.textContent = value;
            } else {
                this.textContent = '';
                this.appendChild(value);
            }
        },
        addClass(this: Element, ...classes: string[]): void {
            this.classList.add(...classList(classes));
        },
        addClasses(this: Element, classes: string[]): void {
            this.classList.add(...classList(classes));
        },
        removeClass(this: Element, ...classes: string[]): void {
            this.classList.remove(...classList(classes));
        },
        removeClasses(this: Element, classes: string[]): void {
            this.classList.remove(...classList(classes));
        },
        toggleClass(this: Element, classes: string | string[], value: boolean): void {
            for (const cls of classList(classes)) this.classList.toggle(cls, value);
        },
        hasClass(this: Element, cls: string): boolean {
            return this.classList.contains(cls);
        },
        setAttr(this: Element, name: string, value: string | number | boolean | null): void {
            if (value === null) this.removeAttribute(name);
            else this.setAttribute(name, String(value));
        },
        setAttrs(this: Element, attrs: Record<string, string | number | boolean | null>): void {
            for (const [name, value] of Object.entries(attrs)) {
                if (value === null) this.removeAttribute(name);
                else this.setAttribute(name, String(value));
            }
        },
        getAttr(this: Element, name: string): string | null {
            return this.getAttribute(name);
        },
        find(this: Element, selector: string): Element | null {
            return this.querySelector(selector);
        },
        findAll(this: Element, selector: string): Element[] {
            return Array.from(this.querySelectorAll(selector));
        },
    };
    for (const [name, fn] of Object.entries(elementMethods)) define(win.Element.prototype, name, fn);

    // ── HTMLElement ─────────────────────────────────────────────────────────
    const htmlElementMethods: Record<string, unknown> = {
        show(this: HTMLElement): void {
            this.style.display = '';
        },
        hide(this: HTMLElement): void {
            this.style.display = 'none';
        },
        toggle(this: HTMLElement, show: boolean): void {
            this.style.display = show ? '' : 'none';
        },
        toggleVisibility(this: HTMLElement, visible: boolean): void {
            this.style.visibility = visible ? '' : 'hidden';
        },
        isShown(this: HTMLElement): boolean {
            return this.isConnected && this.style.display !== 'none';
        },
        setCssStyles(this: HTMLElement, styles: Partial<CSSStyleDeclaration>): void {
            Object.assign(this.style, styles);
        },
        setCssProps(this: HTMLElement, props: Record<string, string>): void {
            for (const [name, value] of Object.entries(props)) this.style.setProperty(name, value);
        },
        onClickEvent(
            this: HTMLElement,
            listener: (ev: MouseEvent) => unknown,
            options?: AddEventListenerOptions,
        ): void {
            this.addEventListener('click', listener as EventListener, options);
        },
    };
    for (const [name, fn] of Object.entries(htmlElementMethods)) define(win.HTMLElement.prototype, name, fn);

    // ── Globals ─────────────────────────────────────────────────────────────
    const globals: Record<string, unknown> = {
        createEl: (tag: string, info?: ElementInfo, callback?: Callback<HTMLElement>) =>
            makeEl(() => doc.createElement(tag), undefined, info, callback),
        createDiv: (info?: ElementInfo, callback?: Callback<HTMLDivElement>) =>
            makeEl(() => doc.createElement('div'), undefined, info, callback),
        createSpan: (info?: ElementInfo, callback?: Callback<HTMLSpanElement>) =>
            makeEl(() => doc.createElement('span'), undefined, info, callback),
        createSvg: (tag: string, info?: ElementInfo, callback?: Callback<SVGElement>) =>
            makeEl(() => doc.createElementNS(SVG_NS, tag) as SVGElement, undefined, info, callback),
        createFragment: (callback?: (el: DocumentFragment) => void) => {
            const fragment = doc.createDocumentFragment();
            callback?.(fragment);
            return fragment;
        },
    };
    for (const [name, fn] of Object.entries(globals)) define(win, name, fn);
    // Obsidian's popout-aware globals: the focused window and its document.
    define(win, 'activeWindow', win);
    define(win, 'activeDocument', doc);
}
