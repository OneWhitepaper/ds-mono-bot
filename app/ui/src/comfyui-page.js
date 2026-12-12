import { createElement as h, Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { CheckIcon, ChevronLeftIcon, FileIcon, PlugIcon, RefreshIcon } from '../../../ds-bot/src/client/icons.js'
import { dateLocale } from '../../../ds-bot/src/client/i18n.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { Choice, EmptyState, SettingRow, SettingSection, StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { comfyErrorText, comfyRequest } from './comfyui-api.js'
import { COMFYUI_DESCRIPTION, ComfyButton } from './comfyui-card.js'
import { comfyText as text } from './comfyui-copy.js'
import { ComfyDialog, ComfyErrorContext, ComfyWorkflows } from './comfyui-workflows.js'

export const COMFYUI_PAGE = 'comfyui'
const STATUSES = {
  preparing: 'Checking', submitting: 'Submitting', submission_unknown: 'Submission needs review', queued: 'Queued',
  running: 'Running', recovering: 'Recovering status', succeeded: 'Completed', completed: 'Completed',
  delivery_failed: 'Results ready', collecting: 'Delivering', delivering: 'Delivering', failed: 'Failed', cancelled: 'Cancelled', cancel_requested: 'Cancel requested',
}
const CANCELLABLE_JOBS = new Set(['queued', 'running'])
const RUNTIME_STATES = {
  missing: 'Not installed', installing: 'Installing', downloading: 'Downloading', verifying: 'Verifying', extracting: 'Extracting',
  initializing: 'Initializing', checking: 'Checking', starting: 'Starting', ready: 'Ready', stopped: 'Stopped', running: 'Running',
  error: 'Failed', cancelled: 'Cancelled',
}
const RUNTIME_ACTIVE = new Set(['installing', 'downloading', 'verifying', 'extracting', 'initializing', 'checking', 'starting'])
const jobStatus = value => text(STATUSES[value] ?? 'Unavailable')
const runtimeState = value => text(RUNTIME_STATES[value] ?? 'Unavailable')
const endpoint = 'http://127.0.0.1:8188'

export function useComfyPlugin(active) {
  const [data, setData] = useState(null)
  const [failure, setFailure] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const activeRequest = useRef(null)
  const activeMutation = useRef(false)
  const alive = useRef(true)
  const refresh = useCallback(async () => {
    if (!alive.current) return
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    try {
      const result = await comfyRequest('status', {}, controller.signal)
      if (!controller.signal.aborted) { setData(result); setFailure('') }
    } catch (failure) {
      if (!controller.signal.aborted) setFailure(failure.message)
    } finally {
      if (activeRequest.current === controller) activeRequest.current = null
    }
  }, [])
  useEffect(() => {
    alive.current = true
    void refresh()
    return () => { alive.current = false; activeRequest.current?.abort() }
  }, [refresh])
  useEffect(() => {
    if (!active || !data?.enabled) return undefined
    const timer = setInterval(() => { if (!activeRequest.current) void refresh() }, 3500)
    return () => clearInterval(timer)
  }, [active, data?.enabled, refresh])
  const request = useCallback(async (action, args, onSuccess, successNotice) => {
    const interrupt = action === 'runtime' && args?.operation === 'cancel'
    if (activeMutation.current && !interrupt) return
    if (!interrupt) {
      activeMutation.current = true
      setBusy(args?.operation || action)
    }
    setError('')
    setNotice('')
    try {
      const result = await comfyRequest(action, args)
      if (alive.current) {
        if ((action === 'enable' || action === 'disable') && result?.enabled !== undefined) setData(result)
        if (action === 'runtime' && result?.managed) setData(previous => previous ? { ...previous, runtime: result } : previous)
        const instance = action === 'connect' ? result : action === 'detectExternal' ? result?.instance : null
        if (instance?.id) setData(previous => previous ? {
          ...previous, instances: [...(previous.instances ?? []).filter(item => item.id !== instance.id), instance],
        } : previous)
        if (action === 'disconnect' && result === true) setData(previous => previous ? {
          ...previous, instances: (previous.instances ?? []).filter(item => item.id !== args.instanceId),
        } : previous)
        const updated = action === 'addWorkflows' ? result.added : action === 'import' ? result
          : ['configure', 'compile', 'publish', 'unpublish'].includes(action) ? [result] : []
        if (updated.length) setData(previous => {
          const workflows = new Map(previous.workflows.map(item => [item.id, item]))
          for (const workflow of updated) workflows.set(workflow.id, workflow)
          return { ...previous, workflows: [...workflows.values()] }
        })
        if (action === 'trial') setData(previous => ({ ...previous, workflows: previous.workflows.map(workflow =>
          workflow.id === result.workflowId ? { ...workflow, lastTrial: result, previewUrl: null } : workflow) }))
        void refresh()
        if (successNotice) setNotice(text(successNotice))
        onSuccess?.(result)
      }
      return result
    } catch (failure) {
      if (alive.current) setError(failure.message)
    } finally {
      if (!interrupt) {
        activeMutation.current = false
        if (alive.current) setBusy('')
      }
    }
  }, [refresh])
  const clearMessages = useCallback(() => { setNotice(''); setError('') }, [])
  return { data, failure, error, notice, busy, request, refresh, clearMessages }
}

function useJobs(active) {
  const [jobs, setJobs] = useState(null)
  const [error, setError] = useState('')
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick(value => value + 1), [])
  useEffect(() => {
    if (!active) return undefined
    const controller = new AbortController()
    let timer
    const poll = async () => {
      try {
        const result = await comfyRequest('jobs', {}, controller.signal)
        if (controller.signal.aborted) return
        setJobs(result)
        setError('')
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2500)
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [active, tick])
  return { jobs, error, reload }
}

function readableTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat(dateLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(date)
}

function prettyBytes(value) {
  if (!Number.isFinite(value) || value <= 0) return ''
  const units = ['B', 'KiB', 'MiB', 'GiB']
  const power = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)))
  return new Intl.NumberFormat(dateLocale(), { maximumFractionDigits: 1 }).format(value / 1024 ** power) + ' ' + units[power]
}

function jobSubject(job, subjects) {
  const { source } = job
  const entries = [
    [subjects?.projects, source?.projectId],
    [subjects?.rooms, source?.roomId],
    [subjects?.bots, source?.botId],
  ]
  const names = entries.flatMap(([items, id]) => items?.find(item => item.id === id)?.name ?? [])
  const run = job.runCount ? text('Run {index} of {count}', { index: job.runIndex, count: job.runCount }) : null
  return [names.join(' · '), run, readableTime(job.createdAt)].filter(Boolean).join(' · ')
}

function jobProgress(job) {
  const { current, total } = job.progress ?? {}
  return Number.isFinite(current) && Number.isFinite(total) && total > 0 && current >= 0 && current <= total
    ? { value: current, max: total } : null
}

function ComfyJobs({ jobs, error, reload, subjects, workflows, busy, request, readOnly, onOpenSource, onPublish }) {
  return h('div', { className: 'dsb-comfy-jobs' },
    h(StatusAlert, { error }),
    !jobs ? !error && h('p', { className: 'bt-set-hint', role: 'status' }, text('Loading…'))
      : !jobs.length ? h(EmptyState, null, text('No ComfyUI tasks yet.'))
        : h(SettingSection, null, jobs.map(job => {
          const progress = jobProgress(job)
          const source = job.source
          const publishable = !readOnly && job.status === 'succeeded' && workflows.some(workflow =>
            !workflow.published && workflow.id === job.workflowId && workflow.revision === job.revision && workflow.lastTrial?.id === job.id)
          const error = comfyErrorText(typeof job.error === 'string' ? job.error : job.error?.message ?? '')
          return h(SettingRow, { key: job.id, stack: true, label: h('span', { className: 'dsb-comfy-job-title' },
            h('strong', null, job.name), h('span', { className: 'dsb-comfy-tag', 'data-status': job.status }, jobStatus(job.status))),
            hint: jobSubject(job, subjects), className: 'dsb-comfy-job',
          },
          h('div', { className: 'dsb-comfy-job-content' },
            progress ? h('progress', { ...progress, 'aria-label': jobStatus(job.status) }) : null,
            job.status === 'queued' && Number.isInteger(job.queuePosition) && job.queuePosition > 0
              ? h('span', { className: 'bt-set-hint' }, text('Queue position {number}', { number: job.queuePosition })) : null,
            h(StatusAlert, { error }),
            h('div', { className: 'dsb-comfy-actions' },
              publishable ? h(ComfyButton, { label: 'Choose access and publish', primary: true, disabled: busy, onClick: () => onPublish(job.workflowId) }) : null,
              job.outputs?.map(output => h(ComfyButton, { key: output.id, label: output.name, icon: h(FileIcon), disabled: busy || !output.id,
                title: text('Open result'), onClick: () => void request('openOutput', { jobId: job.id, outputId: output.id }),
              })),
              onOpenSource && source?.sessionId ? h(ComfyButton, { label: 'Open conversation', onClick: () => onOpenSource(source) }) : null,
              CANCELLABLE_JOBS.has(job.status) && !readOnly && job.canCancel !== false ? h(ComfyButton, { label: 'Cancel', disabled: busy,
                onClick: () => void request('cancel', { jobId: job.id }, reload),
              }) : null,
              job.status === 'delivery_failed' && !readOnly ? h(ComfyButton, { label: 'Retry delivery', disabled: busy,
                onClick: () => void request('retryDelivery', { jobId: job.id }, reload),
              }) : null)))
        })))
}

function ConnectInstance({ open, leaving, busy, request, onClose, onConnected }) {
  const [url, setUrl] = useState(endpoint)
  const [label, setLabel] = useState('')
  const [user, setUser] = useState('')
  const submit = event => {
    event.preventDefault()
    void request('connect', { url: url.trim(), label: label.trim(), user: user.trim() }, onConnected)
  }
  return h(ComfyDialog, { title: 'Connect existing ComfyUI', open, leaving, busy, onClose, as: 'form', onSubmit: submit,
    footer: h(ComfyButton, { label: 'Connect', primary: true, type: 'submit', disabled: busy || !url.trim() }) },
  h('label', { className: 'dsb-comfy-field' }, text('ComfyUI address'),
    h('input', { className: 'bt-input', inputMode: 'url', autoCapitalize: 'none', spellCheck: false,
      value: url, placeholder: endpoint, required: true, disabled: busy,
      onChange: event => setUrl(event.target.value) })),
  h('label', { className: 'dsb-comfy-field' }, text('Instance name (optional)'),
    h('input', { className: 'bt-input', value: label, maxLength: 100, disabled: busy, onChange: event => setLabel(event.target.value) })),
  h('label', { className: 'dsb-comfy-field' }, text('ComfyUI user ID (optional)'),
    h('input', { className: 'bt-input', value: user, maxLength: 96, disabled: busy, onChange: event => setUser(event.target.value) })))
}

function DetectedInstances({ candidates, open, leaving, busy, onClose, onManual, onConnect }) {
  return h(ComfyDialog, { title: 'Choose a ComfyUI instance', open, leaving, busy, onClose,
    footer: h(ComfyButton, { label: 'Enter address', disabled: busy, onClick: onManual }),
  }, h(SettingSection, null, candidates.map(instance => h(SettingRow, {
    key: JSON.stringify([instance.url, instance.user]), label: instance.label || instance.url,
    hint: [instance.url, instance.version, instance.device, instance.user].filter(Boolean).join(' · '),
    stack: true, className: 'dsb-comfy-candidate',
  }, instance.connected ? h('span', { className: 'dsb-comfy-tag' }, text('Already connected'))
    : h(ComfyButton, { label: 'Connect', primary: true, disabled: busy, onClick: () => onConnect(instance),
      'aria-label': text('Connect to {address}', { address: [instance.url, instance.user].filter(Boolean).join(' · ') }),
    })))))
}

function ManagedRuntime({ managed, run, busy, readOnly, onRemove, onInstall }) {
  const active = RUNTIME_ACTIVE.has(managed.state)
  const running = managed.state === 'running' || Boolean(managed.address)
  const installed = managed.installed === true
  const canInstall = !readOnly && managed.supported && !installed
  const disabled = Boolean(busy || readOnly || active)
  const changeDisabled = disabled || running
  const state = running && managed.state === 'error' ? 'running' : managed.state
  const modelDirectories = managed.modelDirectories ?? []
  if (!managed.supported && !installed) return h(SettingSection, { title: text('Managed installation') },
    h(SettingRow, { label: text('Managed installation is unavailable for this platform.') }))
  const instance = h(SettingSection, { title: text('Managed instance') },
    h(SettingRow, { label: text('Engine state'), hint: [runtimeState(state), managed.version].filter(Boolean).join(' · ') },
      active ? h(ComfyButton, { label: 'Cancel', disabled: readOnly, onClick: () => run('cancel') }) : null),
    managed.address ? h(SettingRow, { label: text('ComfyUI address'), hint: managed.address }) : null,
    managed.directory ? h(SettingRow, { label: text('Installation folder'), hint: managed.directory }) : null,
    managed.size && !installed ? h(SettingRow, { label: text('Download size'), hint: prettyBytes(managed.size) }) : null,
    managed.requiredBytes && !installed ? h(SettingRow, { label: text('Free space required'), hint: prettyBytes(managed.requiredBytes) }) : null,
    active && managed.totalBytes > 0 ? h(SettingRow, { label: text('Downloading'), hint: prettyBytes(managed.completedBytes) + ' / ' + prettyBytes(managed.totalBytes) },
      h('progress', { value: managed.completedBytes, max: managed.totalBytes, 'aria-label': text('Downloading') })) : null,
    managed.error ? h(SettingRow, { label: h(StatusAlert, { error: comfyErrorText(managed.error) }) }) : null,
    canInstall ? h(SettingRow, { label: text('Managed installation'), className: 'dsb-comfy-row-actions' },
      h(ComfyButton, { label: 'Install with MoMo', primary: true, disabled, onClick: () => onInstall('download') }),
      h(ComfyButton, { label: 'Choose a local environment package', disabled, onClick: () => onInstall('archive') })) : null,
    installed && !readOnly ? h(SettingRow, {
      label: text('Runtime'), hint: running ? text('Stop the engine to change its installation.') : null, className: 'dsb-comfy-row-actions', stack: true,
    },
      h(ComfyButton, { label: running ? 'Stop engine' : 'Start engine', disabled, onClick: () => run(running ? 'stopManaged' : 'startManaged') }),
      h(ComfyButton, { label: 'Test connection', disabled: disabled || !running, onClick: () => run('checkManaged', {}, 'Connection verified.') }),
      h(ComfyButton, { label: 'Repair engine', disabled: changeDisabled, onClick: () => run('repairManaged') }),
      managed.canRollback ? h(ComfyButton, { label: 'Rollback engine', disabled: changeDisabled, onClick: () => run('rollbackManaged') }) : null,
      h(ComfyButton, { label: 'Uninstall engine', disabled, onClick: onRemove })) : null)
  const modelFolders = h(SettingSection, {
    title: text('Model folders'), action: readOnly ? null : h(ComfyButton, {
      label: 'Add model folder', disabled: changeDisabled, onClick: () => run('addModelDirectory'),
    }),
  },
  h(SettingRow, { label: text('Choose the models folder that contains subfolders such as checkpoints, loras and vae.'),
    hint: running ? text('Stop the engine to change model folders.') : null }),
  modelDirectories.map(({ id, path }) => h(SettingRow, {
    key: id, label: h('span', { title: path }, path), className: 'dsb-comfy-model-folder', stack: true,
  }, readOnly ? null : h(ComfyButton, { label: 'Remove model folder', disabled: changeDisabled, onClick: () => run('removeModelDirectory', { id }) }))))
  return h(Fragment, null, instance, modelFolders)
}

function ComfyRuntime({ data, readOnly, request, busy, onBack, detection, setDetection, detect, onConnected }) {
  const [modal, setModal] = useState(null)
  const choosing = detection?.status === 'choose'
  const displayedModal = modal ?? (choosing ? detection : null)
  const [kept, leaving] = useLinger(displayedModal, 160)
  const cli = data.runtime?.cli ?? {}
  const managed = data.runtime?.managed ?? {}
  const instances = data.instances ?? []
  const hasExternal = instances.some(instance => instance.kind === 'external')
  const verified = instances.some(instance => instance.kind === 'external' && instance.id === detection?.instance?.id)
  const close = () => { setModal(null); if (choosing) setDetection(null) }
  const manual = () => { if (choosing) setDetection(null); setModal({ kind: 'connect' }) }
  const connected = instance => { close(); onConnected(instance) }
  const connectCandidate = ({ url, user }) => {
    void request('connect', { url, user }, connected)
  }
  const testConnection = instance => {
    if (instance.kind === 'managed') {
      void request('test', { instanceId: instance.id }, null, 'Connection verified.')
      return
    }
    if (detection?.instance?.id === instance.id) setDetection(null)
    void request('test', { instanceId: instance.id }, result => setDetection({ status: 'connected', instance: result }))
  }
  const run = (operation, args, notice) => { void request('runtime', { operation, ...args }, null, notice) }
  const confirmText = kept?.kind === 'disconnect' ? 'Remove this connection?'
    : kept?.kind === 'uninstall' ? 'Uninstall the engine?' : 'Disable plugin'
  const confirm = () => {
    if (kept.kind === 'disconnect') void request('disconnect', { instanceId: kept.instanceId }, close)
    else if (kept.kind === 'uninstall') void request('runtime', { operation: 'removeManaged' }, close)
    else void request('disable', {}, () => { close(); onBack() })
  }
  return h('div', { className: 'dsb-comfy-runtime' },
    h(SettingSection, { title: text('Existing instances'), action: (hasExternal || !readOnly) && h('div', { className: 'dsb-comfy-actions dsb-comfy-connection-actions' },
      hasExternal && h('span', { className: 'dsb-comfy-tag dsb-comfy-connection-state', role: 'status',
        'data-status': verified ? 'verified' : 'saved',
      }, verified && h(CheckIcon), text(verified ? 'Connection successful' : 'Connection saved')),
      !readOnly && h(ComfyButton, { label: 'Enter address', disabled: busy, onClick: manual }),
      !readOnly && h(ComfyButton, { label: busy === 'detectExternal' ? 'Detecting…' : 'Detect and connect', icon: h(PlugIcon),
        disabled: busy, primary: true, onClick: detect,
      })),
    }, detection?.status === 'none' ? h(SettingRow, { label: h(StatusAlert, {
      notice: text('No running ComfyUI instance was found. Start ComfyUI and detect again, or enter its address.'),
    }) }) : null,
    instances.length ? instances.map(instance => h(SettingRow, {
      key: instance.id, label: instance.label || instance.url, stack: true,
      hint: [instance.url, instance.version, instance.device, instance.user, text(instance.kind === 'managed' ? 'Managed instance' : 'Existing instance')].filter(Boolean).join(' · '),
      className: 'dsb-comfy-row-actions',
    },
    h(ComfyButton, { label: 'Test connection', disabled: busy, onClick: () => testConnection(instance) }),
    h(ComfyButton, { label: 'Open editor', disabled: busy, onClick: () => void request('openEditor', { instanceId: instance.id }) }),
    !readOnly && instance.kind !== 'managed' ? h(ComfyButton, { label: 'Remove connection', disabled: busy,
      onClick: () => setModal({ kind: 'disconnect', instanceId: instance.id }),
    }) : null)) : h(SettingRow, { label: text('No connected instances.') })),
    h(SettingSection, { title: text('ComfyUI tools') },
      h(SettingRow, { label: [runtimeState(cli.state), cli.version].filter(Boolean).join(' · '), hint: text('The tools connect MoMo to the local engine.') },
        cli.state === 'installing' ? h(ComfyButton, { label: 'Cancel', disabled: readOnly, onClick: () => run('cancel') })
          : cli.state === 'ready' || readOnly ? null : h(ComfyButton, { label: 'Set up tools', disabled: busy, onClick: () => run('setupCli') })),
      cli.error ? h(SettingRow, { label: h(StatusAlert, { error: comfyErrorText(cli.error) }) }) : null),
    h(ManagedRuntime, { managed, run, busy, readOnly,
      onInstall: source => run('installManaged', { source }), onRemove: () => setModal({ kind: 'uninstall' }),
    }),
    !readOnly ? h('div', { className: 'dsb-comfy-actions' }, h(ComfyButton, { label: 'Disable plugin', disabled: busy, onClick: () => setModal({ kind: 'disable' }) })) : null,
    kept?.kind === 'connect' ? h(ConnectInstance, { open: Boolean(displayedModal), leaving, busy, request, onClose: close, onConnected: connected })
      : kept?.status === 'choose' ? h(DetectedInstances, { candidates: kept.candidates, open: Boolean(displayedModal), leaving, busy,
        onClose: close, onManual: manual, onConnect: connectCandidate,
      }) : kept ? h(ComfyDialog, {
        title: confirmText, open: Boolean(displayedModal), leaving, busy, onClose: close,
        footer: h(Fragment, null, h(ComfyButton, { label: 'Cancel', disabled: busy, onClick: close }),
          h(ComfyButton, { label: kept.kind === 'disconnect' ? 'Remove connection' : kept.kind === 'uninstall' ? 'Uninstall engine' : 'Disable plugin',
            primary: true, disabled: busy, onClick: confirm,
          })),
      }, kept.kind === 'disconnect' ? h('p', { className: 'bt-set-hint' }, text('Workflows from this instance will need a connection to run again.'))
        : kept.kind === 'uninstall' ? h('p', { className: 'bt-set-hint' }, text('Keep models, workflows and output files.')) : null) : null)
}

export function ComfyUIPage({ plugin, readOnly, onBack, onOpenSource }) {
  const [tab, setTab] = useState('workflows')
  const [detection, setDetection] = useState(null)
  const [preferredId, setPreferredId] = useState('')
  const [selected, setSelected] = useState(null)
  const [scan, setScan] = useState(0)
  const { data, failure, busy, error, notice, refresh, request, clearMessages } = plugin
  const { jobs, error: jobsError, reload } = useJobs(Boolean(data?.enabled && tab === 'jobs'))
  const back = useRef(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  const choose = next => { setTab(next); clearMessages() }
  const connected = instance => {
    setDetection({ status: 'connected', instance })
    setPreferredId(instance.id)
    setSelected(null)
    choose('workflows')
  }
  const detect = () => {
    setDetection(null)
    void request('detectExternal', {}, result => result?.instance ? connected(result.instance) : setDetection(result))
  }
  return h(ComfyErrorContext.Provider, { value: error },
    h('div', { className: 'dsb-comfy-page', 'data-comfyui-plugin': '' },
      h('button', { ref: back, type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon dsb-comfy-back', onClick: onBack },
        h(ChevronLeftIcon), text('Plugins')),
      h('header', { className: 'dsb-plugin-center-heading' },
        h('div', null, h('h1', null, 'ComfyUI'), h('p', null, text(COMFYUI_DESCRIPTION))),
        h(ComfyButton, { label: 'Refresh', icon: h(RefreshIcon), disabled: Boolean(busy), onClick: () => { void refresh(); reload(); setScan(value => value + 1) } })),
      h(StatusAlert, { error: error || failure, notice }),
      !data ? !failure && h('p', { className: 'bt-set-hint', role: 'status' }, text('Loading…'))
        : !data.enabled ? h(SettingSection, null,
          h(SettingRow, { label: text('ComfyUI is not installed in MoMo.') },
            h(ComfyButton, { label: 'Install', primary: true, disabled: busy || readOnly, onClick: () => void request('enable') })))
          : h(Fragment, null,
            h('div', { className: 'dsb-comfy-tab-row' }, h(Choice, {
              label: text('Plugin overview'), value: tab, options: [['workflows', text('Workflows')], ['jobs', text('Jobs')], ['runtime', text('Runtime')]],
              pick: choose, translate: false, disabled: Boolean(busy),
            })),
            tab === 'workflows' ? h(ComfyWorkflows, { data, busy: Boolean(busy), readOnly, request,
              preferredId, setPreferredId, selected, setSelected, scan, onConnect: () => { choose('runtime'); detect() },
              onRuntime: () => choose('runtime'), onJobs: () => choose('jobs'), jobStatus })
              : tab === 'jobs' ? h(ComfyJobs, { jobs, error: jobsError, reload, subjects: data.subjects, workflows: data.workflows,
                onPublish: id => { setSelected({ id, publish: true }); choose('workflows') },
                busy: Boolean(busy), readOnly, request, onOpenSource,
              }) : h(ComfyRuntime, { data, busy, readOnly, request, onBack, detection, setDetection, detect, onConnected: connected }))))
}
