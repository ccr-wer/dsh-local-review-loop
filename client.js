/**
 * Client half: the Settings section.
 *
 * Plain module format DSH serves for client plugins (no build step). All data
 * comes from the host over the plugin's own RPC channel.
 *
 * UI conventions borrowed from dsh-xmarket:
 *  - colours come from DSH theme tokens (`--dsw-alias-*`) with hex fallbacks,
 *    so light/dark both work and a renamed token only loses the fallback;
 *  - one explicit phase (`loading` / `ready` / `error`) instead of a pile of
 *    booleans, so a failed load can never render as "no engines";
 *  - transient feedback via `flash()`, which clears itself.
 */

window.__ModuleLoader__.load({
  // Must equal the package name: the host matches what it loaded against what
  // this call registers, and a scoped package name no longer reads as the bare
  // directory name.
  id: '@ccr-wer/dsh-local-review-loop',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const C = {
      text: 'var(--dsw-alias-label-primary, #1f2328)',
      sub: 'var(--dsw-alias-label-secondary, #667085)',
      faint: 'var(--dsw-alias-label-tertiary, #98a2b3)',
      card: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      soft: 'var(--dsw-alias-bg-layer-2, #f5f6f8)',
      border: 'var(--dsw-alias-border-l2, #e4e7ec)',
      borderSoft: 'var(--dsw-alias-border-l1, #f0f1f3)',
      brand: 'var(--dsw-alias-brand-primary, #4176e6)',
      danger: 'var(--dsw-alias-state-error-primary, #d92d20)',
      ok: 'var(--dsw-alias-state-success-primary, #067647)',
    }
    const tint = (token, percent) => `color-mix(in srgb, ${token} ${percent}%, transparent)`

    const DICT = {
      nav: '本地模型验收',
      title: '本地模型验收',
      subtitle: '设置本机执行模型；任务在会话里交给 Agent 执行，不在这里录入。',
      scan: '重新扫描',
      clean: '清理全部缓存',
      cleanOne: '清理缓存', resident: '驻留',
          keepAlive: '驻留时长',
          keepAliveHint: '如 5m / 30s，留空用 Ollama 默认；llama.cpp 不适用', queued: '排队',
      save: '保存',
      engines: '本地引擎',
      none: '未发现本地引擎（Ollama / llama.cpp）',
      noneHint: '确认 Ollama 已在 11434 运行，或 llama.cpp 的 server 已启动后再点“重新扫描”。',
      reviewer: '审查模型',
      reviewerOn: '使用当前会话模型',
      reviewerOff: '宿主未提供会话模型',
      model: '执行模型',
      rounds: '最大轮数',
      enable: '作为子 Agent 启用',
      enableOn: '已启用',
      enableOff: '未启用',
      needEngine: '未发现本地模型，无法启用',
      needModel: '引擎已就绪但没有模型，无法启用',
      startOllama: '启动 Ollama',
      startLlama: '启动 llama.cpp',
      starting: '启动中…',
      llamaPath: 'gguf 模型路径',
      llamaPathHint: '启动 llama.cpp 需要本地 gguf 文件路径',
      pathSaved: '路径已保存',
      started: '已就绪',
      busy: '处理中…',
      unavailable: '宿主未提供 connection 服务，此页只读。',
      cleaned: '清理完成',
      notRunning: '未运行，无需清理',
      failed: '操作失败：',
      retry: '重试',
      models: '个模型',
    }
    const t = key => DICT[key] ?? key

    const CSS = `
      .lrl-root { max-width: 920px; padding: 4px 2px 24px; color: ${C.text}; }
      .lrl-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
      .lrl-title { margin: 0; font-size: 15px; line-height: 1.4; font-weight: 500; }
      .lrl-sub { margin: 6px 0 0; font-size: 13px; line-height: 1.65; color: ${C.sub}; max-width: 620px; }
      .lrl-pill { flex: none; padding: 2px 9px; border-radius: 999px; font-size: 11px; line-height: 18px; white-space: nowrap; }
      .lrl-pill.on { color: ${C.ok}; background: ${tint(C.ok, 12)}; }
      .lrl-pill.off { color: ${C.faint}; background: ${tint(C.faint, 12)}; }
      .lrl-card { border: 1px solid ${C.border}; border-radius: 10px; background: ${C.card}; padding: 14px 16px; margin-bottom: 12px; }
      .lrl-card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
      .lrl-label { font-size: 13px; color: ${C.sub}; }
      .lrl-note { font-size: 12px; color: ${C.faint}; }
      .lrl-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 0; border-top: 1px solid ${C.borderSoft}; }
      .lrl-row:first-of-type { border-top: none; }
      .lrl-engine { padding: 8px 0; border-top: 1px solid ${C.borderSoft}; }
      .lrl-engine:first-of-type { border-top: none; }
      .lrl-engine-head { display: flex; align-items: center; gap: 8px; }
      .lrl-tag { padding: 0 7px; border-radius: 999px; font-size: 11px; line-height: 18px; color: ${C.brand}; background: ${tint(C.brand, 12)}; }
      .lrl-models { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 6px; }
      .lrl-chip { padding: 1px 8px; border-radius: 6px; font-size: 12px; color: ${C.sub}; background: ${C.soft}; }
      .lrl-empty { padding: 14px 0 4px; }
      .lrl-empty strong { display: block; font-size: 13px; font-weight: 500; margin-bottom: 4px; }
      .lrl-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
      .lrl-btn { border: 1px solid ${C.border}; background: transparent; color: ${C.text}; border-radius: 7px; padding: 5px 12px; font-size: 12px; line-height: 20px; cursor: pointer; }
      .lrl-btn:hover:not(:disabled) { border-color: ${C.brand}; color: ${C.brand}; }
      .lrl-btn:disabled { opacity: .45; cursor: default; }
      .lrl-btn.primary { border-color: ${C.brand}; color: ${C.brand}; }
      .lrl-btn:focus, .lrl-btn:focus-visible { outline: none !important; }
      .lrl-select { background: transparent; color: ${C.text}; border: 1px solid ${C.border}; border-radius: 7px; padding: 3px 8px; font-size: 12px; max-width: 260px; }
      .lrl-switch { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; }
      .lrl-switch input { margin: 0; cursor: pointer; }
      .lrl-toast { margin-top: 10px; padding: 8px 12px; border-radius: 8px; font-size: 12px; color: ${C.ok}; background: ${tint(C.ok, 10)}; white-space: pre-wrap; }
      .lrl-error { margin-top: 10px; padding: 8px 12px; border-radius: 8px; font-size: 12px; color: ${C.danger}; background: ${tint(C.danger, 10)}; white-space: pre-wrap; }
    `

    function Section(props) {
      const rpc = props.rpc
      const [state, setState] = React.useState({ phase: 'loading', data: null, error: '' })
      const [choice, setChoice] = React.useState({ model: '', maxRounds: 3, enabled: false })
      const [toast, setToast] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [llamaModel, setLlamaModel] = React.useState('')
      const [keepAlive, setKeepAlive] = React.useState('')
      const [starting, setStarting] = React.useState('')

      const call = async (endpoint, payload) => {
        if (typeof rpc !== 'function') throw new Error(t('unavailable'))
        return rpc(endpoint, payload ?? {})
      }

      const flash = text => {
        setToast(text)
        setTimeout(() => setToast(''), 3500)
      }

      const applyData = data => {
        const engines = data?.engines ?? []
        const first = engines.flatMap(engine => engine.models ?? [])[0]?.id ?? ''
        setChoice({
          model: data?.config?.model || first,
          maxRounds: data?.config?.maxRounds ?? 3,
          enabled: data?.config?.enabled === true,
        })
        setLlamaModel(data?.config?.llamacppModel ?? '')
        setKeepAlive(data?.config?.keepAlive ?? '')
        setState({ phase: 'ready', data, error: '' })
      }

      const load = async () => {
        setState(prev => ({ ...prev, phase: prev.data ? 'ready' : 'loading', error: '' }))
        try {
          applyData(await call('status'))
        } catch (error) {
          setState(prev => ({ phase: prev.data ? 'ready' : 'error', data: prev.data, error: String(error?.message ?? error) }))
        }
      }

      // 按引擎清理：只传 kind 时后端只处理那一个引擎，各用各的接口。
      const clean = async kind => {
        setBusy(true)
        try {
          const result = await call('clean', kind ? { kind } : {})
          const rows = result?.results ?? []
          if (kind && rows.length === 0) {
            flash(`${kind} ${t('notRunning')}`)
          } else {
            const detail = rows.map(row => `${row.model}: ${row.detail}`).join('\n')
            flash(detail === '' ? t('cleaned') : `${t('cleaned')}\n${detail}`)
          }
          await load()
        } catch (error) {
          setState(prev => ({ ...prev, error: String(error?.message ?? error) }))
        } finally {
          setBusy(false)
        }
      }

      // 统一构造保存载荷：空模型名不发送，否则会把已选好的模型洗成空字符串。
      const payload = extra => {
        const body = {
          maxRounds: Number(choice.maxRounds) || 3,
          enabled: choice.enabled,
          llamacppModel: llamaModel,
          keepAlive,
          ...extra,
        }
        if (choice.model !== '') body.model = choice.model
        return body
      }

      const save = async () => {
        setBusy(true)
        try {
          await call('save', payload())
          flash('已保存')
        } catch (error) {
          setState(prev => ({ ...prev, error: String(error?.message ?? error) }))
        } finally {
          setBusy(false)
        }
      }

      // 路径失焦即保存：输入框里的东西不应该靠“记得点保存”才不丢。
      const persistPath = async () => {
        try {
          await call('save', payload())
          flash(t('pathSaved'))
        } catch (error) {
          setState(prev => ({ ...prev, error: String(error?.message ?? error) }))
        }
      }

      // 停止只对插件自己拉起的进程生效；手动启动的会得到一句说明而不是被盲杀。
      const stopEngine = async kind => {
        setStopping(kind)
        try {
          const result = await call('stop', { kind })
          flash(result?.stopped ? `${kind} ${t('stoppedLabel')}` : (result?.reason ?? t('stoppedLabel')))
          await load()
        } catch (error) {
          setState(prev => ({ ...prev, error: String(error?.message ?? error) }))
        } finally {
          setStopping('')
        }
      }

      const toggle = async next => {
        const value = next === true
        setChoice(prev => ({ ...prev, enabled: value }))
        try {
          await call('save', payload({ enabled: value }))
          flash(value ? t('enableOn') : t('enableOff'))
        } catch (error) {
          setChoice(prev => ({ ...prev, enabled: !value }))
          setState(prev => ({ ...prev, error: String(error?.message ?? error) }))
        }
      }

      // 启动引擎：点一下就在后台拉起，然后等它就绪并重新扫描。
      const startEngine = async kind => {
        setStarting(kind)
        try {
          if (kind === 'llamacpp') {
            await call('save', payload())
          }
          const result = await call('start', { kind })
          flash(result?.running ? `${kind} ${t('started')}` : (result?.reason ?? `${kind} 启动超时`))
          await load()
        } catch (error) {
          setState(prev => ({ ...prev, error: String(error?.message ?? error) }))
        } finally {
          setStarting('')
        }
      }

      React.useEffect(() => { load() }, [])

      const engines = state.data?.engines ?? []
      const models = engines.flatMap(engine => engine.models ?? [])
      const reviewer = state.data?.reviewerAvailable === true
      const hasOllama = engines.some(engine => engine.kind === 'ollama')
      const hasLlama = engines.some(engine => engine.kind === 'llamacpp')
      // 驻留与排队来自 status 的同一次返回：Ollama 报得出，llama.cpp 报不出，缺失就不显示。
      const residentRows = state.data?.resident ?? []
      const queueRows = state.data?.queue ?? []
      const residentOf = engine => residentRows.find(row => row.baseUrl === engine.baseUrl)?.models ?? []
      const mb = bytes => Math.round(bytes / 1048576)
      const liveLine = [
        residentRows.length === 0
          ? ''
          : `${t('resident')} ${residentRows.reduce((n, row) => n + row.models.length, 0)} · ${mb(residentRows.reduce((n, row) => n + row.models.reduce((s, m) => s + (m.vramBytes ?? 0), 0), 0))} MB`,
        queueRows.length === 0
          ? ''
          : `${t('queued')} ${queueRows.reduce((n, row) => n + (row.waiting ?? 0) + (row.running ?? 0), 0)}`,
      ].filter(Boolean).join(' · ')

      return h('div', { className: 'lrl-root' }, [
        h('style', { key: 'css' }, CSS),

        h('div', { className: 'lrl-head', key: 'head' }, [
          h('div', { key: 'text' }, [
            h('h3', { className: 'lrl-title', key: 't' }, t('title')),
            h('p', { className: 'lrl-sub', key: 's' }, t('subtitle')),
          ]),
          h('span', {
            key: 'pill',
            className: `lrl-pill ${reviewer ? 'on' : 'off'}`,
            title: reviewer ? t('reviewerOn') : t('reviewerOff'),
          }, reviewer ? t('reviewerOn') : t('reviewerOff')),
        ]),

        h('div', { className: 'lrl-card', key: 'engines' }, [
          h('div', { className: 'lrl-card-head', key: 'h' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('engines')),
            h('span', { className: 'lrl-note', key: 'n' },
              [
                engines.length === 0 ? '' : `${engines.length} 个引擎 · ${models.length} ${t('models')}`,
                liveLine,
              ].filter(Boolean).join('  ·  ')),
          ]),
          state.phase === 'loading' && engines.length === 0
            ? h('div', { className: 'lrl-note', key: 'load' }, t('busy'))
            : engines.length === 0
              ? h('div', { className: 'lrl-empty', key: 'empty' }, [
                  h('strong', { key: 'a' }, t('none')),
                  h('span', { className: 'lrl-note', key: 'b' }, t('noneHint')),
                ])
              : engines.map((engine, index) => h('div', { className: 'lrl-engine', key: `e${index}` }, [
                  h('div', { className: 'lrl-engine-head', key: 'h' }, [
                    h('span', { className: 'lrl-tag', key: 'tag' }, engine.kind),
                    h('span', { className: 'lrl-note', key: 'u' },
                      [
                        engine.baseUrl,
                        residentOf(engine).length === 0
                          ? ''
                          : `${t('resident')} ${residentOf(engine).length}（${mb(residentOf(engine).reduce((s, m) => s + (m.vramBytes ?? 0), 0))} MB）`,
                      ].filter(Boolean).join(' · ')),
                    h('button', {
                      key: 'c',
                      className: 'lrl-btn',
                      style: { marginLeft: 'auto', padding: '2px 8px', fontSize: 11 },
                      disabled: busy || starting !== '',
                      onClick: () => clean(engine.kind),
                    }, t('cleanOne')),
                  ]),
                  h('div', { className: 'lrl-models', key: 'm' },
                    (engine.models ?? []).length === 0
                      ? h('span', { className: 'lrl-note', key: 'none' }, '（无模型）')
                      : (engine.models ?? []).map((m, i) => h('span', { className: 'lrl-chip', key: `m${i}` }, m.id))),
                ])),
          h('div', { className: 'lrl-actions', key: 'start' }, [
            !hasOllama
              ? h('button', {
                  key: 'so',
                  className: 'lrl-btn',
                  disabled: starting !== '',
                  onClick: () => startEngine('ollama'),
                }, starting === 'ollama' ? t('starting') : t('startOllama'))
              : null,
            !hasLlama
              ? h('button', {
                  key: 'sl',
                  className: 'lrl-btn',
                  disabled: starting !== '' || llamaModel.trim() === '',
                  title: llamaModel.trim() === '' ? t('llamaPathHint') : undefined,
                  onClick: () => startEngine('llamacpp'),
                }, starting === 'llamacpp' ? t('starting') : t('startLlama'))
              : null,
          ]),
          !hasLlama
            ? h('div', { className: 'lrl-row', key: 'llamapath' }, [
                h('span', { className: 'lrl-label', key: 'l' }, t('llamaPath')),
                h('input', {
                  key: 'i',
                  className: 'lrl-select',
                  type: 'text',
                  placeholder: 'D:\\models\\qwen2.5-7b.gguf',
                  value: llamaModel,
                  style: { width: 320 },
                  onChange: event => setLlamaModel(event.target.value),
                  onBlur: () => persistPath(),
                }),
              ])
            : null,
        ]),

        h('div', { className: 'lrl-card', key: 'config' }, [
          h('div', { className: 'lrl-card-head', key: 'h' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('title')),
            h('span', { className: 'lrl-note', key: 'n' }, state.data?.scannedAt ?? ''),
          ]),
          h('div', { className: 'lrl-row', key: 'enable' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('enable')),
            h('label', { className: 'lrl-switch', key: 'sw' }, [
              h('input', {
                key: 'cb',
                type: 'checkbox',
                checked: choice.enabled,
                disabled: models.length === 0,
                onChange: event => toggle(event.target.checked),
              }),
              h('span', {
                key: 'v',
                className: 'lrl-note',
                style: choice.enabled && models.length > 0 ? { color: C.ok } : undefined,
              }, models.length === 0
                ? (engines.length === 0 ? t('needEngine') : t('needModel'))
                : (choice.enabled ? t('enableOn') : t('enableOff'))),
            ]),
          ]),
          h('div', { className: 'lrl-row', key: 'model' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('model')),
            h('select', {
              key: 's',
              className: 'lrl-select',
              value: choice.model,
              onChange: event => setChoice(prev => ({ ...prev, model: event.target.value })),
            }, models.length === 0
              ? h('option', { key: 'none', value: '' }, '—')
              : models.map((m, i) => h('option', { key: `m${i}`, value: m.id }, m.id))),
          ]),
          h('div', { className: 'lrl-row', key: 'rounds' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('rounds')),
            h('input', {
              key: 'i',
              className: 'lrl-select',
              type: 'number',
              min: 1,
              max: 10,
              value: choice.maxRounds,
              style: { width: 72 },
              onChange: event => setChoice(prev => ({ ...prev, maxRounds: event.target.value })),
            }),
          ]),
          h('div', { className: 'lrl-row', key: 'keepalive' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('keepAlive')),
            h('input', {
              key: 'i',
              className: 'lrl-select',
              type: 'text',
              placeholder: '5m',
              value: keepAlive,
              style: { width: 90 },
              onChange: event => setKeepAlive(event.target.value),
              onBlur: () => { save().catch(() => {}) },
            }),
            h('span', { className: 'lrl-note', key: 'n' }, t('keepAliveHint')),
          ]),
          h('div', { className: 'lrl-actions', key: 'actions' }, [
            h('button', { key: 'save', className: 'lrl-btn primary', disabled: busy, onClick: save }, t('save')),
            h('button', { key: 'scan', className: 'lrl-btn', disabled: busy, onClick: load }, t('scan')),
            h('button', { key: 'clean', className: 'lrl-btn', disabled: busy, onClick: clean }, t('clean')),
          ]),
        ]),

        toast ? h('div', { className: 'lrl-toast', key: 'toast' }, toast) : null,
        state.error
          ? h('div', { className: 'lrl-error', key: 'err' }, [
              h('div', { key: 'm' }, `${t('failed')}${state.error}`),
              h('button', { key: 'r', className: 'lrl-btn', style: { marginTop: 8 }, onClick: load }, t('retry')),
            ])
          : null,
      ])
    }

    return {
      // cordis refuses property access on an un-injected service.
      inject: ['slots', 'connection'],
      apply(ctx) {
        const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection
        const rpc = async (endpoint, payload) => {
          const table = connection?.rpc
          if (!table || typeof table.call !== 'function') throw new Error(t('unavailable'))
          const reply = await table.call('/api', `local-review-loop/${endpoint}`, payload)
          if (reply?.ok !== true) throw new Error(reply?.error?.message ?? `${endpoint} 调用失败`)
          return reply.value
        }
        if (typeof ctx.slots?.inject === 'function') {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'local-review-loop',
            order: 91,
            label: () => t('nav'),
          }, props => h(Section, { ...props, rpc })))
        }
      },
    }
  },
})
