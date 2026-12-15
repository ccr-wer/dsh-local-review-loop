/**
 * Client half: the Settings section.
 *
 * Written in the plain module format DSH serves for client plugins (no build
 * step). Everything shown comes from the host over the plugin's own RPC
 * channel; the section never touches the filesystem or the local engines
 * directly. A host build that exposes no connection simply renders the
 * "unavailable" state instead of breaking the page.
 */

window.__ModuleLoader__.load({
  id: 'dsh-local-review-loop',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const DICT = {
      nav: '本地模型验收',
      title: '本地模型验收',
      subtitle: '设置本机执行模型；任务在会话里交给 Agent 执行，不在这里录入。',
      scan: '重新扫描',
      clean: '清理全部缓存',
      save: '保存',
      engines: '本地引擎',
      none: '未发现本地引擎（Ollama / llama.cpp）',
      reviewer: '审查模型',
      reviewerOn: '使用当前会话模型',
      reviewerOff: '宿主未提供会话模型',
      model: '执行模型',
      rounds: '最大轮数',
      task: '任务',
      taskHint: '交给本地模型执行，当前会话模型验收',
      run: '开始执行',
      running: '执行中…',
      result: '结果',
      noTask: '先写任务内容',
      status: {
        accepted: '已通过验收',
        exhausted: '达到轮数上限仍未通过',
        'review-unavailable': '审查模型不可用',
        'generate-failed': '本地模型执行失败',
        'review-failed': '审查调用失败',
        'no-engine': '没有可用本地引擎',
        'no-model': '本地引擎没有已加载模型',
        'no-task': '未填写任务',
        aborted: '已中止',
      },
      busy: '处理中…',
      unavailable: '宿主未提供 connection 服务，此页只读。',
      cleaned: '清理完成：',
      failed: '操作失败：',
    }
    const t = key => DICT[key] ?? key

    const CSS = `
      .lrl-root { display:flex; flex-direction:column; gap:14px; padding:4px 2px 8px; font-size:13px; }
      .lrl-head h3 { margin:0 0 4px; font-size:15px; font-weight:600; }
      .lrl-head p { margin:0; opacity:.62; font-size:12px; }
      .lrl-card { border:1px solid rgba(127,127,127,.24); border-radius:10px; padding:12px 14px; }
      .lrl-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:5px 0; }
      .lrl-label { opacity:.72; }
      .lrl-engine { display:flex; flex-direction:column; gap:6px; }
      .lrl-tag { display:inline-block; padding:1px 7px; border-radius:999px; font-size:11px; background:rgba(87,153,255,.14); color:#4a86ff; }
      .lrl-models { opacity:.7; font-size:12px; line-height:1.6; word-break:break-all; }
      .lrl-actions { display:flex; gap:8px; flex-wrap:wrap; }
      .lrl-btn { border:1px solid rgba(127,127,127,.35); background:transparent; color:inherit; border-radius:7px; padding:5px 12px; font-size:12px; cursor:pointer; }
      .lrl-btn:hover { border-color:#4a86ff; color:#4a86ff; }
      .lrl-btn:disabled { opacity:.45; cursor:default; }
      .lrl-btn.primary { border-color:#4a86ff; color:#4a86ff; }
      .lrl-note { font-size:12px; opacity:.7; }
      .lrl-err { color:#e0554b; font-size:12px; white-space:pre-wrap; }
      .lrl-select { background:transparent; color:inherit; border:1px solid rgba(127,127,127,.35); border-radius:7px; padding:3px 8px; font-size:12px; max-width:240px; }
    `

    function Section(props) {
      const rpc = props.rpc
      const [state, setState] = React.useState({ loading: true, error: '', data: null, notice: '' })
      const [choice, setChoice] = React.useState({ model: '', maxRounds: 3 })

      const call = async (endpoint, payload) => {
        if (typeof rpc !== 'function') throw new Error(t('unavailable'))
        return rpc(endpoint, payload ?? {})
      }

      const load = async () => {
        setState(prev => ({ ...prev, loading: true, error: '' }))
        try {
          const data = await call('status')
          setState({ loading: false, error: '', data, notice: '' })
          const first = data?.engines?.[0]?.models?.[0]?.id ?? ''
          setChoice({
            model: data?.config?.model ?? first,
            maxRounds: data?.config?.maxRounds ?? 3,
          })
        } catch (error) {
          setState({ loading: false, error: String(error?.message ?? error), data: null, notice: '' })
        }
      }

      const clean = async () => {
        setState(prev => ({ ...prev, loading: true, notice: '' }))
        try {
          const result = await call('clean')
          const rows = (result?.results ?? []).map(row => `${row.model}: ${row.detail}`).join('\n')
          setState(prev => ({ ...prev, loading: false, notice: `${t('cleaned')}${rows}` }))
          await load()
        } catch (error) {
          setState(prev => ({ ...prev, loading: false, error: String(error?.message ?? error) }))
        }
      }

      const save = async () => {
        setState(prev => ({ ...prev, loading: true, notice: '' }))
        try {
          await call('save', { model: choice.model, maxRounds: Number(choice.maxRounds) || 3 })
          setState(prev => ({ ...prev, loading: false, notice: '已保存' }))
        } catch (error) {
          setState(prev => ({ ...prev, loading: false, error: String(error?.message ?? error) }))
        }
      }

      React.useEffect(() => { load() }, [])

      const engines = state.data?.engines ?? []
      const models = engines.flatMap(engine => engine.models ?? [])

      return h('div', { className: 'lrl-root' }, [
        h('style', { key: 'css' }, CSS),
        h('div', { className: 'lrl-head', key: 'head' }, [
          h('h3', { key: 't' }, t('title')),
          h('p', { key: 's' }, t('subtitle')),
        ]),

        h('div', { className: 'lrl-card', key: 'engines' }, [
          h('div', { className: 'lrl-row', key: 'h' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('engines')),
            h('span', { className: 'lrl-note', key: 'n' }, state.data?.scannedAt ?? ''),
          ]),
          engines.length === 0
            ? h('div', { className: 'lrl-note', key: 'empty' }, t('none'))
            : engines.map((engine, index) => h('div', { className: 'lrl-engine', key: `e${index}` }, [
                h('div', { key: 'k' }, [
                  h('span', { className: 'lrl-tag', key: 'tag' }, engine.kind),
                  h('span', { key: 'u', style: { marginLeft: 8, fontSize: 12, opacity: 0.7 } }, engine.baseUrl),
                ]),
                h('div', { className: 'lrl-models', key: 'm' }, (engine.models ?? []).map(m => m.id).join(' · ') || '—'),
              ])),
        ]),

        h('div', { className: 'lrl-card', key: 'config' }, [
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
              onChange: event => setChoice(prev => ({ ...prev, maxRounds: event.target.value })),
              style: { width: 72 },
            }),
          ]),
          h('div', { className: 'lrl-row', key: 'reviewer' }, [
            h('span', { className: 'lrl-label', key: 'l' }, t('reviewer')),
            h('span', { className: 'lrl-note', key: 'v' }, state.data?.reviewerAvailable ? t('reviewerOn') : t('reviewerOff')),
          ]),
          h('div', { className: 'lrl-actions', key: 'actions' }, [
            h('button', { key: 'save', className: 'lrl-btn primary', disabled: state.loading, onClick: save }, t('save')),
            h('button', { key: 'scan', className: 'lrl-btn', disabled: state.loading, onClick: load }, t('scan')),
            h('button', { key: 'clean', className: 'lrl-btn', disabled: state.loading, onClick: clean }, t('clean')),
          ]),
        ]),

        state.notice ? h('div', { className: 'lrl-note', key: 'notice', style: { whiteSpace: 'pre-wrap' } }, state.notice) : null,
        state.error ? h('div', { className: 'lrl-err', key: 'err' }, `${t('failed')}${state.error}`) : null,
        state.loading ? h('div', { className: 'lrl-note', key: 'busy' }, t('busy')) : null,
      ])
    }

    return {
      // cordis refuses property access on an un-injected service — that is what
      // produced `cannot get property "slots" without inject`.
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
