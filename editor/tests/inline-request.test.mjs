/**
 * The inline-completion request must describe the buffer the user is looking at.
 *
 * The editor keeps a "committed" snapshot so the assistant's latency stays out
 * of the measurement. That snapshot must never replace the live text: a user
 * who just typed a new Ansible group would otherwise ask the model to continue
 * a file from before the group existed.
 *
 * These tests mount the real tab component with a hook runtime and a Monaco
 * stub, drive the provider the way Monaco does, and inspect the body of the
 * `complete` request. No model is called.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const CLIENT_SOURCE = fileURLToPath(new URL('../client.js', import.meta.url))
const DEFAULT_ANSWER = 'web-prod-01\n'

const sameDeps = (left, right) =>
  Array.isArray(left) &&
  Array.isArray(right) &&
  left.length === right.length &&
  left.every((value, index) => Object.is(value, right[index]))

/**
 * A minimal hook runtime: state, memo and effects survive re-renders by slot
 * index, `ref` objects attached during render are real, and effects with equal
 * deps do not re-run. Enough for the component under test; not a renderer.
 */
function createHookReact() {
  let component
  let props
  let cursor = 0
  let queued = false
  let pendingEffects = []
  const slots = []
  const refs = []
  const memos = []
  const effects = []

  const render = () => {
    cursor = 0
    pendingEffects = []
    component(props)
    for (const effect of pendingEffects) {
      const previous = effects[effect.index]
      if (previous !== undefined && sameDeps(previous.deps, effect.deps)) continue
      if (typeof previous?.cleanup === 'function') previous.cleanup()
      const cleanup = effect.fn()
      effects[effect.index] = { deps: effect.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
  }

  const schedule = () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      render()
    })
  }

  const React = {
    Fragment: 'fragment',
    createElement: (type, elementProps, ...children) => {
      const nextProps = elementProps ?? {}
      // React assigns refs during the commit; the editor host is read by an
      // effect, so it has to be a real object by then.
      if (nextProps.ref !== null && typeof nextProps.ref === 'object') {
        nextProps.ref.current = { type }
      }
      return { type, props: nextProps, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [
        slots[index],
        (value) => {
          const next = typeof value === 'function' ? value(slots[index]) : value
          if (Object.is(next, slots[index])) return
          slots[index] = next
          schedule()
        },
      ]
    },
    useEffect(fn, deps) {
      pendingEffects.push({ index: cursor++, fn, deps })
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useMemo(factory, deps) {
      const index = cursor++
      const previous = memos[index]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.value
      const value = factory()
      memos[index] = { deps, value }
      return value
    },
    useRef: (value) => {
      const index = cursor++
      if (!(index in refs)) refs[index] = { current: value }
      return refs[index]
    },
  }

  return {
    React,
    mount(nextComponent, nextProps) {
      component = nextComponent
      props = nextProps
      render()
    },
  }
}

function createDocument() {
  return {
    head: { appendChild() {} },
    documentElement: { lang: 'en' },
    createElement: () => ({
      attributes: {},
      textContent: '',
      setAttribute(name, value) {
        this.attributes[name] = value
      },
      remove() {},
    }),
  }
}

function createHost() {
  const host = { registrations: [], tabTypes: [], closeHandlers: [], effects: [], slotInjections: [] }
  host.ctx = {
    theme: { getTheme: () => 'dark' },
    sidebarRight: {
      registerCloseHandler(kind, handler) {
        host.closeHandlers.push({ kind, handler })
        return () => {}
      },
    },
    sidebarRightTabs: {
      register(config) {
        host.tabTypes.push(config)
        return () => {}
      },
    },
    slots: {
      inject(name, register) {
        host.slotInjections.push(name)
        register()
      },
      register(config, component) {
        host.registrations.push({ config, component })
        return () => {}
      },
    },
    effect(apply, label) {
      host.effects.push(label)
      apply()
    },
  }
  return host
}

const jsonResponse = (payload) => ({ ok: true, json: async () => payload })

/**
 * Mount the editor tab against a fake Monaco and a fake host.
 *
 * The returned handle lets a test drive the buffer the way Monaco would, call
 * the registered inline-completion provider, and inspect every `complete`
 * request body.
 */
async function mountEditor(options = {}) {
  const initialText = options.text ?? '[web_dev]\nweb-dev-01\n'
  const language = options.language ?? 'ini'
  const answer = options.answer ?? (() => ({ text: DEFAULT_ANSWER, durationMs: 1 }))
  const renderer = createHookReact()
  const source = await readFile(CLIENT_SOURCE, 'utf8')
  const completeCalls = []
  const changeListeners = []

  const model = {
    text: initialText,
    version: 1,
    // The provider compares the live position with the one it was called with,
    // so both are the same object; the offset is what the request carries.
    position: { lineNumber: 1, column: 1, offset: initialText.length },
    selection: options.selection ?? null,
    getValue() {
      return this.text
    },
    getVersionId() {
      return this.version
    },
    getOffsetAt(position) {
      return position.offset
    },
    getValueInRange() {
      return this.selection?.text ?? ''
    },
  }

  let provider
  const editor = {
    getModel: () => model,
    getPosition: () => model.position,
    getSelection: () => model.selection,
    onDidChangeModelContent(listener) {
      changeListeners.push(listener)
      return { dispose() {} }
    },
    addCommand() {},
    dispose() {},
  }
  const monaco = {
    editor: { create: () => editor },
    languages: {
      registerInlineCompletionsProvider(_language, next) {
        provider = next
        return { dispose() {} }
      },
    },
    KeyMod: { CtrlCmd: 1, Alt: 2 },
    KeyCode: { Space: 32, KeyS: 83, KeyB: 66 },
  }

  const window = {
    __ModuleLoader__: {
      load(definition) {
        this.definition = definition
      },
    },
    monaco,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const operation = String(url).split('/').pop()
    if (operation === 'prefs') {
      return jsonResponse({ preferences: { contextLeft: 4000, contextRight: 1000, autoSuggest: true, answerLines: 5 } })
    }
    if (operation === 'open') {
      return jsonResponse({
        id: 'doc-1',
        sessionId: 'session-1',
        text: initialText,
        language,
        readOnly: false,
        smartTab: true,
        token: 'token-1',
        displayPath: 'inventory.ini',
        relativePath: 'inventory.ini',
        context: { left: 4000, right: 1000 },
        completionExcluded: false,
      })
    }
    if (operation === 'complete') {
      completeCalls.push(JSON.parse(init.body))
      return jsonResponse(await answer(JSON.parse(init.body)))
    }
    return jsonResponse({})
  }

  const restore = () => {
    globalThis.fetch = originalFetch
  }

  try {
    const run = new Function('window', 'document', source)
    run(window, createDocument())
    const definition = window.__ModuleLoader__.definition
    const plugin = definition.factory((id) => {
      if (id === 'react') return renderer.React
      throw new Error(`unexpected require: ${id}`)
    })
    const host = createHost()
    plugin.apply(host.ctx)

    const pane = host.registrations.find((entry) => entry.config.name === 'sidebar.right.pane.tab')
    assert.ok(pane, 'the tab component is registered')
    renderer.mount(pane.component, {
      tab: { id: 'tab-1', contentId: 'dsh-resource://file/session/session-1/inventory.ini' },
    })

    for (let attempt = 0; attempt < 200 && provider === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(provider, 'the inline-completion provider was registered')

    const complete = async () => {
      const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }
      return provider.provideInlineCompletions(model, model.position, { triggerKind: 1 }, token)
    }

    return {
      model,
      completeCalls,
      complete,
      /** Report the buffer the way Monaco does after an edit. */
      setBuffer(nextText, nextOffset = nextText.length) {
        model.text = nextText
        model.version += 1
        model.position = { lineNumber: 1, column: 1, offset: nextOffset }
        for (const listener of changeListeners) listener()
      },
      restore,
    }
  } catch (cause) {
    restore()
    throw cause
  }
}

test('a request after typing carries the live buffer, not the committed snapshot', async () => {
  const before = '[web_dev]\nweb-dev-01\n'
  const afterTyping = `${before}\n[web_stage]\nweb-stage-01\n`
  const editor = await mountEditor({ text: before })
  try {
    await editor.complete()
    assert.equal(editor.completeCalls.length, 1, 'the first explicit request is sent')

    // The user types the next group: Monaco reports the edit and the buffer is
    // now `afterTyping`, with the cursor at its end.
    editor.setBuffer(afterTyping)

    const result = await editor.complete()
    assert.equal(editor.completeCalls.length, 2, 'the second explicit request is sent')

    const request = editor.completeCalls[1]
    assert.equal(request.text, afterTyping, 'the model must receive the buffer the user sees')
    assert.equal(request.offset, afterTyping.length, 'the cursor offset must belong to that buffer')
    // Monaco inserts the answer at the cursor; the component only supplies text
    // and range, so this is the whole insertion contract from its side.
    assert.equal(result.items.length, 1, 'the answer is offered as one completion')
    assert.equal(result.items[0].insertText, DEFAULT_ANSWER)
    assert.deepEqual(result.items[0].range, {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 1,
    })
  } finally {
    editor.restore()
  }
})

test('the first request after opening sends the whole untouched buffer', async () => {
  const text = '[web_dev]\nweb-dev-01\n'
  const editor = await mountEditor({ text })
  try {
    await editor.complete()
    const request = editor.completeCalls[0]
    assert.equal(request.text, text)
    assert.equal(request.offset, text.length)
  } finally {
    editor.restore()
  }
})

test('an edit above the cursor sends the new buffer and the shifted offset', async () => {
  const before = '[web_dev]\nweb-dev-01\n\n[web_prod]\nweb-prod-01\n'
  const editor = await mountEditor({ text: before })
  try {
    await editor.complete()

    // A group is inserted at the top while the cursor stays before the last
    // known group; the offset the model receives must be relative to the new
    // text, not to the buffer from the first request.
    const inserted = '[web_stage]\nweb-stage-01\n\n'
    const afterTyping = `${inserted}${before}`
    const cursor = inserted.length + before.lastIndexOf('[web_prod]')
    editor.setBuffer(afterTyping, cursor)

    await editor.complete()
    const request = editor.completeCalls[1]
    assert.equal(request.text, afterTyping)
    assert.equal(request.offset, cursor)
    assert.notEqual(request.offset, afterTyping.length, 'the cursor is not at the end of the file')
  } finally {
    editor.restore()
  }
})

test('Windows line endings survive the request byte for byte', async () => {
  const before = '[web_dev]\r\nweb-dev-01\r\n'
  const afterTyping = `${before}\r\n[web_stage]\r\nweb-stage-01\r\n`
  const editor = await mountEditor({ text: before })
  try {
    await editor.complete()
    editor.setBuffer(afterTyping)
    await editor.complete()

    const request = editor.completeCalls[1]
    assert.equal(request.text, afterTyping)
    assert.equal(request.offset, afterTyping.length)
  } finally {
    editor.restore()
  }
})

test('no request is made while text is selected', async () => {
  const text = '[web_dev]\nweb-dev-01\n'
  const editor = await mountEditor({ text, selection: { isEmpty: () => false, text: 'web-dev-01' } })
  try {
    const result = await editor.complete()
    assert.deepEqual(result.items, [], 'a selection suppresses the suggestion')
    assert.equal(editor.completeCalls.length, 0, 'the model is not asked to continue a selection')
  } finally {
    editor.restore()
  }
})

test('an answer that arrives after the buffer changed is dropped', async () => {
  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  const editor = await mountEditor({
    text: '[web_dev]\nweb-dev-01\n',
    answer: () => pending,
  })
  try {
    const request = editor.complete()
    // The user edits while the request is in flight: the version no longer
    // matches, so no suggestion may be inserted at the original position.
    editor.setBuffer('[web_dev]\nweb-dev-01\n\n[web_stage]\nweb-stage-01\n')
    release({ text: DEFAULT_ANSWER, durationMs: 1 })

    const result = await request
    assert.deepEqual(result.items, [], 'the stale answer is not offered')
  } finally {
    editor.restore()
  }
})
