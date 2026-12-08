import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'
import { useLinger } from './motion.js'
import { ESCAPE_PRIORITY } from './overlay-hooks.js'
import { SelectMenu, SettingRow as Row, SettingSection as Section, StatusAlert, SwitchRow } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { cloudImageModel } from '../shared/cloud-image-model.js'

const fromCustom = custom => ({ baseUrl: custom?.baseUrl ?? '', model: custom?.model ?? '', apiKey: '', responseFormat: custom?.responseFormat ?? 'default', supportsEdits: custom?.supportsEdits === true })
const sourceName = source => t(source === 'cloud' ? 'MoMo Cloud' : 'Custom image API')
const choice = route => route ? `${route.catalogId === true ? 'cloud-catalog' : route.source}:${route.model}` : 'off'
const modelName = (route, catalog) => {
  const model = cloudImageModel(catalog, route)
  return [model?.name || route.model, model?.group].filter(Boolean).join(' · ')
}
const billingNote = source => source === 'cloud' ? t('Uses the balance and billing of your MoMo Cloud account.') : t('Your provider bills this usage. It does not use your MoMo Cloud balance.')
const CLOUD_STATUS = {
  'signed-out': 'Sign in to your MoMo account to see available image models.',
  unsupported: 'This MoMo Cloud site does not support image generation yet.',
  unavailable: 'Could not load cloud image models. Refresh to retry.',
}

function endpointOrigin(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.origin
  } catch { /* An incomplete URL has no usable origin. */ }
  return null
}

function Field({ label, hint, name, type = 'text', value, disabled, onChange, placeholder, maxLength }) {
  return h(Row, { label: t(label), hint, asLabel: true, className: 'bt-image-setting-field' },
    h('input', {
      className: 'bt-bs-input', type, value, placeholder, disabled, maxLength,
      autoComplete: type === 'password' ? 'new-password' : 'off',
      spellCheck: false,
      autoCapitalize: 'none',
      onChange: event => onChange(name, event.target.value),
    }))
}

function ConfirmImageAction({ action, leaving, cloud, disabled, close, apply }) {
  const cancel = useRef(null)
  const detailsId = useId()
  const route = action.route
  const title = t(route ? 'Test image' : 'Remove custom API')
  return h(Dialog, {
    title, label: title, size: 'sm', onClose: close, portal: true, leaving,
    dataAttrs: { 'aria-describedby': detailsId },
    focusTrap: true, initialFocusRef: cancel, escapePriority: ESCAPE_PRIORITY.MODAL_CHILD,
    footer: [
      h('button', { key: 'cancel', ref: cancel, type: 'button', className: 'bt-soft bt-soft-sm', disabled: leaving, onClick: close }, t('Cancel')),
      h('button', { key: 'apply', type: 'button', className: route ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm bt-image-remove', disabled: disabled || leaving, onClick: apply }, t(route ? 'Generate one image' : 'Remove custom API')),
    ],
  }, h('div', { className: 'bt-image-test-copy' },
    route ? h('p', null, t('{source} · {model}', { source: sourceName(route.source), model: modelName(route, cloud) })) : null,
    h('p', { id: detailsId, className: 'bt-set-hint' }, route
      ? t('One image will be generated and may be charged. {billing}', { billing: billingNote(route.source) })
      : t('This removes the saved address, model and API key from MoMo.'))))
}

export function ImageGenerationPage({ actions, readOnly = false }) {
  const [status, setStatus] = useState(null)
  const [draft, setDraft] = useState(() => fromCustom(null))
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [feedbackInCustom, setFeedbackInCustom] = useState(false)
  const [preview, setPreview] = useState(null)
  const [confirm, setConfirm] = useState(null)
  const [shownConfirm, leaving] = useLinger(confirm, 160)
  const active = useRef(false)
  const operation = useRef(null)

  useEffect(() => {
    let live = true
    active.current = true
    Promise.resolve().then(() => actions.imageGeneration()).then(next => {
      if (!live) return
      setStatus(next)
      setDraft(fromCustom(next?.custom))
    }).catch(() => { if (live) setError(t('Could not load image generation settings.')) })
    return () => { live = false; active.current = false }
  }, [actions])

  const run = async (name, perform, accept, fallback, inCustom = false) => {
    if (operation.current) return
    operation.current = name
    setBusy(name)
    setError('')
    setNotice('')
    setFeedbackInCustom(inCustom)
    try {
      const next = await perform()
      if (active.current) accept(next)
    } catch (failure) {
      if (active.current) setError(failure?.message ? hostText(failure.message) : t(fallback))
    } finally {
      operation.current = null
      if (active.current) setBusy(null)
    }
  }

  const cloud = status?.cloud
  const models = cloud?.status === 'ready' ? cloud.models ?? [] : []
  const custom = status?.custom
  const selected = status?.selection ?? null
  const baseUrl = draft.baseUrl.trim()
  const model = draft.model.trim()
  const nextKey = draft.apiKey.trim()
  const { responseFormat, supportsEdits } = draft
  const origin = endpointOrigin(baseUrl)
  const endpointChanged = baseUrl !== (custom?.baseUrl ?? '')
  const originChanged = origin !== null && origin !== endpointOrigin(custom?.baseUrl)
  const dirty = endpointChanged || model !== (custom?.model ?? '') || nextKey !== '' || responseFormat !== (custom?.responseFormat ?? 'default') || supportsEdits !== (custom?.supportsEdits === true)
  const hasKey = custom?.hasKey === true
  const needsKey = (!hasKey || originChanged) && !nextKey
  const editable = !readOnly && status != null && status.enabled !== false && !busy
  const canSave = editable && dirty && origin !== null && model !== '' && !needsKey
  const routes = [
    ...models.map(entry => ({ source: 'cloud', model: entry.id,
      ...(cloud.catalogVersion === 2 ? { catalogId: true } : {}), supportsEdits: entry.supportsEdits === true,
      pickerHidden: entry.pickerHidden === true })),
    ...(hasKey && custom.model ? [{ source: 'custom', model: custom.model, supportsEdits: custom.supportsEdits === true }] : []),
  ]
  const options = [
    { value: 'off', label: t('Off') },
    ...routes.filter(route => !route.pickerHidden || choice(route) === choice(selected)).map(route => ({
      value: choice(route), disabled: route.pickerHidden, label: t(route.supportsEdits ? '{source} · {model} · Can edit' : '{source} · {model}', { source: sourceName(route.source), model: modelName(route, cloud) }),
    })),
  ]
  const oldCloud = cloud?.catalogVersion === 2 && selected?.catalogId !== true ? cloudImageModel(cloud, selected) : undefined
  const activeRoute = oldCloud ? { ...selected, supportsEdits: oldCloud.supportsEdits === true }
    : selected && routes.find(route => choice(route) === choice(selected))
  const selectedReady = Boolean(activeRoute)
  if (oldCloud) options.push({ value: choice(selected), disabled: true,
    label: t('{source} · {model}', { source: sourceName(selected.source), model: modelName(selected, cloud) }) })
  else if (selected && !selectedReady) options.push({
    value: choice(selected), disabled: true,
    label: t('{source} · {model} (unavailable)', { source: sourceName(selected.source), model: selected.model }),
  })
  const canTest = editable && selectedReady && (selected.source !== 'custom' || !dirty)
  const previewReady = canTest && confirm?.route && choice(confirm.route) === choice(selected)
  const removeReady = editable && Boolean(custom) && confirm?.kind === 'remove'

  const refresh = () => run('refresh', actions.refreshImageGeneration ?? (() => actions.imageGeneration()), next => {
    setStatus(next)
    if (status === null || !dirty) setDraft(fromCustom(next?.custom))
  }, 'Could not load image generation settings.')
  const save = (value, updateCustom = false) => {
    if (!editable) return
    setPreview(null)
    return run('save', () => actions.setImageGeneration(value), next => {
      setStatus(next)
      if (updateCustom || !dirty) setDraft(fromCustom(next?.custom))
      setNotice(t('Image settings saved.'))
    }, 'Could not save. Try again.', updateCustom)
  }
  const setDefault = (id) => {
    const next = id === 'off' ? null : routes.find(route => !route.pickerHidden && choice(route) === id)
    if (next !== undefined) return save({ selection: next ? { source: next.source, model: next.model,
      ...(next.catalogId === true ? { catalogId: true } : {}) } : null })
  }
  const saveCustom = () => {
    if (canSave) return save({ custom: {
      baseUrl, model, ...(supportsEdits || custom?.supportsEdits === true ? { supportsEdits } : {}), ...(responseFormat === 'b64_json' ? { responseFormat } : {}), ...(nextKey ? { apiKey: nextKey } : {}),
    } }, true)
  }
  const test = () => {
    if (!canTest) return
    return run('test', () => actions.testImageGeneration(selected), result => {
      if (result?.ok !== true) {
        setError(result?.message ? hostText(result.message) : t('Could not verify the connection.'))
      } else {
        setNotice(result.verifiedModel ? t('Connected. The model was listed; no image was generated.')
          : result.message ? hostText(result.message) : t('Connected. The model could not be verified without generating an image.'))
      }
    }, 'Could not verify the connection.')
  }
  const confirmAction = () => {
    if (removeReady) {
      setConfirm(null)
      return save({ custom: null }, true)
    }
    if (!previewReady) return
    const { route } = confirm
    setConfirm(null)
    setPreview(null)
    return run('preview', () => actions.previewImageGeneration({ ...route, confirmed: true }), result => {
      if (typeof result?.data !== 'string' || !result.data || !/^image\/(?:png|jpeg|webp)$/.test(result.mime)) {
        setError(t('The image preview could not be displayed.'))
        return
      }
      setPreview(`data:${result.mime};base64,${result.data}`)
    }, 'Image generation failed.')
  }
  const changeDraft = (name, value) => setDraft(current => ({ ...current, [name]: value }))
  const cloudHint = cloud?.status === 'ready'
    ? t(models.length ? 'Uses the balance and billing of your MoMo Cloud account.' : 'No image models are available to this MoMo Cloud account.')
    : t(CLOUD_STATUS[cloud?.status] ?? 'Checking MoMo Cloud…')
  const customHint = originChanged && custom && !nextKey ? t('Enter a new API key when changing the server.')
    : t(hasKey ? 'An API key is saved. Leave blank to keep it.' : 'Enter the API key issued by this provider.')
  const alert = (error || notice) ? h(StatusAlert, { error, notice, className: 'bt-image-setting-alert' }) : null

  return h('div', { className: 'bt-image-settings' },
    h('style', { 'data-ds-bot': 'image-generation-settings' }, IMAGE_GENERATION_SETTINGS_CSS),
    status === null || status.enabled === false ? h(Section, null,
      h(Row, { label: t(status?.enabled === false ? 'Image generation is unavailable in this window.' : error ? 'Image generation' : 'Loading…') },
        error ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: Boolean(busy), onClick: refresh }, t('Retry')) : null), alert)
      : h(Section, null,
        h(Row, { label: t('Default image model'), hint: t('For image requests in Bot and Agent chats that use the built-in engine. Your chat model stays the same.') },
          h(SelectMenu, { value: choice(selected), options, disabled: !editable, onChange: setDefault, 'aria-label': t('Default image model') })),
        activeRoute ? h(Row, { label: t('Image editing'), hint: t(activeRoute.supportsEdits
          ? 'Use a generated or uploaded image as a reference, then ask for changes in the conversation.'
          : activeRoute.source === 'cloud'
            ? 'This MoMo Cloud model has no editing route enabled. Ask the site administrator to enable it, then refresh models.'
            : 'This model can create images from text. Select a model with editing support to use reference images.') }) : null,
        h(Row, { label: t('MoMo Cloud'), hint: cloudHint },
          cloud?.status === 'signed-out' && actions.openSettings ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('momo-account') }, t('MoMo account')) : null,
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: Boolean(busy), onClick: refresh }, t('Refresh models'))),
        h(Row, { label: t('Check the default image model'), hint: selected ? billingNote(selected.source) : t('Choose a saved image model to test it.') },
          h('div', { className: 'bt-image-setting-actions' },
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canTest, onClick: test }, t(busy === 'test' ? 'Checking…' : 'Test connection')),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canTest, onClick: () => { if (canTest) setConfirm({ kind: 'preview', route: selected }) } }, t(busy === 'preview' ? 'Generating…' : 'Test image')))),
        !feedbackInCustom ? alert : null,
        preview ? h(Row, { label: t('Test image preview'), stack: true }, h('img', { className: 'bt-image-test-preview', src: preview, alt: t('Generated test image') })) : null),
    status && status.enabled !== false ? h(Section, { title: t('Custom image API') },
      h(Field, { label: 'Base URL', hint: t('Use an HTTPS endpoint compatible with the OpenAI Images API.'), name: 'baseUrl', type: 'url', value: draft.baseUrl, maxLength: 2048, placeholder: 'https://example.com/v1', disabled: !editable, onChange: changeDraft }),
      h(Field, { label: 'Image model ID', name: 'model', value: draft.model, maxLength: 200, disabled: !editable, onChange: changeDraft }),
      h(Field, { label: 'API key', hint: customHint, name: 'apiKey', type: 'password', value: draft.apiKey, maxLength: 4096, disabled: !editable, onChange: changeDraft }),
      h(Row, { label: t('Image response format'), hint: t('Keep the provider default for GPT Image. Choose Request Base64 if your provider requires a format. Both must return an inline image.') },
        h(SelectMenu, {
          value: responseFormat, disabled: !editable, onChange: value => changeDraft('responseFormat', value), 'aria-label': t('Image response format'),
          options: [{ value: 'default', label: t('Provider default') }, { value: 'b64_json', label: t('Request Base64') }],
        })),
      h(SwitchRow, {
        label: t('Supports reference images and editing'), hint: t('Enable only if this model supports the Images API editing endpoint.'),
        on: supportsEdits, disabled: !editable, onChange: value => changeDraft('supportsEdits', value),
      }),
      h(Row, { label: t('Custom API configuration'), hint: billingNote('custom') },
        h('div', { className: 'bt-image-setting-actions' },
          custom ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !editable, onClick: () => { if (editable) setConfirm({ kind: 'remove' }) } }, t('Remove custom API')) : null,
          h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !canSave, onClick: saveCustom }, t('Save custom API')))),
      feedbackInCustom ? alert : null) : null,
    shownConfirm ? h(ConfirmImageAction, { action: shownConfirm, leaving, cloud, disabled: !previewReady && !removeReady, close: () => setConfirm(null), apply: confirmAction }) : null)
}

const IMAGE_GENERATION_SETTINGS_CSS = `
.bt-image-settings{display:grid;gap:20px}
.bt-image-settings .bt-image-setting-alert{margin:8px 16px 12px;padding:0}
.bt-image-settings .bt-image-setting-field>.bt-bs-input{margin:0;border-color:var(--bt-line-2);background:var(--bt-main);text-align:left}
.bt-image-settings .bt-image-setting-field>.bt-bs-input:focus{border-color:var(--bt-accent)}
.bt-image-setting-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-image-test-copy{padding:0 16px}
.bt-image-test-copy p{overflow-wrap:anywhere}
.bt-ui-dialog .bt-image-remove{color:var(--bt-danger)}
.bt-image-test-preview{display:block;max-width:100%;max-height:280px;object-fit:contain;border-radius:8px}
@container (max-width:440px){.bt-image-settings .bt-image-setting-field>.bt-bs-input{flex:none;width:100%;max-width:none}}
`
