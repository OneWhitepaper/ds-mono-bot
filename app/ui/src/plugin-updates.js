import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { NativeSelect } from '../../../ds-bot/src/client/ui/controls.js'

export async function checkPluginVersions(bundles, request, onProgress, signal) {
  const candidates = (Array.isArray(bundles) ? bundles : []).filter(bundle => bundle.installed && bundle.update === 'registry')
  const checks = []
  onProgress?.({ checked: 0, total: candidates.length })
  for (const bundle of candidates) {
    if (signal?.aborted) break
    try { checks.push({ name: bundle.name, result: await request('engine-plugins-check-version', { name: bundle.name }, signal) }) }
    catch (error) { if (!signal?.aborted) checks.push({ name: bundle.name, error: hostText(error?.message ?? String(error)) }) }
    if (!signal?.aborted) onProgress?.({ checked: checks.length, total: candidates.length })
  }
  return checks
}

const versionChoices = check => check?.result?.status === 'listed'
  ? (check.result.versions ?? []).filter(version => version.bundle && !version.incompatible)
  : []

export function PluginUpdates({ bundles = [], refresh = 0, readOnly = false, disabled = false, onUpdated, onBusyChange }) {
  const [checks, setChecks] = useState([])
  const [progress, setProgress] = useState(null)
  const [selected, setSelected] = useState({})
  const [review, setReview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [gitDraft, setGitDraft] = useState({})
  const controller = useRef()
  const busyRef = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; controller.current?.abort() } }, [])
  const check = async () => {
    if (controller.current || busyRef.current) return
    const next = new AbortController()
    controller.current = next
    try {
      const results = await checkPluginVersions(bundles, call, value => { if (mounted.current) setProgress(value) }, next.signal)
      if (mounted.current) { setChecks(results); setError('') }
    } finally {
      if (controller.current === next) controller.current = null
      if (mounted.current) setProgress(null)
    }
  }
  useEffect(() => { if (refresh > 0) void check() }, [refresh])
  const install = async () => {
    if (!review || readOnly || disabled || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    onBusyChange?.(true)
    setError('')
    setNotice('')
    try {
      const response = await call('engine-plugins-update', review.request)
      const outcome = response?.result ?? response
      const pendingBuilds = outcome?.pendingBuilds ?? response?.pendingBuilds
      if (pendingBuilds?.length && response?.buildApproval) {
        if (mounted.current) setReview({ ...review, packages: pendingBuilds, request: { ...review.request, buildApproval: response.buildApproval } })
        return
      }
      if (outcome?.application === 'failed' || outcome?.application === 'overridden') {
        const detail = outcome?.error?.diagnostic ?? outcome?.error?.code ?? t('Could not change this plugin.')
        const restored = response?.restore ? (response.restore.application === 'failed' ? t('Restoring the previous version failed.') : t('The previous version was restored.')) : ''
        throw new Error([detail, restored].filter(Boolean).join(' '))
      }
      if (mounted.current) {
        if (outcome?.application === 'restart-required') setNotice(t('Restart required for this plugin change to take effect.'))
        setReview(null)
        setChecks(previous => previous.filter(item => item.name !== review.request.name))
      }
      await onUpdated?.()
    } catch (failure) { if (mounted.current) setError(hostText(failure?.message ?? String(failure))) }
    finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
      onBusyChange?.(false)
    }
  }
  const candidates = bundles.filter(bundle => bundle.installed && ['registry', 'git'].includes(bundle.update))
  if (candidates.length === 0) return null
  return h('section', { className: 'dsb-engine-section', 'data-plugin-updates': '' },
    h('div', { className: 'dsb-engine-inline' }, h('h3', null, t('Plugin updates')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || Boolean(progress) || busy,
        onClick: () => { void check() } }, progress ? t('Checking for updates {current}/{total}', { current: progress.checked, total: progress.total }) : t('Check plugin updates'))),
    progress ? h('p', { role: 'status', 'aria-live': 'polite' }, t('Checking for updates {current}/{total}', { current: progress.checked, total: progress.total })) : null,
    error ? h('p', { className: 'bt-danger', role: 'alert' }, error) : null,
    notice ? h('p', { role: 'status' }, notice) : null,
    checks.map(item => {
      const versions = versionChoices(item)
      const picked = versions.find(version => version.version === selected[item.name]) ?? versions.find(version => !version.prerelease) ?? versions[0]
      return h('div', { key: item.name, className: 'dsb-plug-row', 'data-plugin-update': item.name },
        h('div', { className: 'dsb-plug-copy' }, h('span', { className: 'dsb-plug-name' }, item.name),
          item.error || item.result?.status === 'refused' ? h('span', { className: 'bt-danger', role: 'alert' }, item.error || hostText(item.result.reason))
            : versions.length === 0 ? h('span', { className: 'bt-note' }, t('No compatible updates found.')) : null),
        versions.length ? h(NativeSelect, { 'aria-label': t('Update version for {name}', { name: item.name }), value: picked?.version, disabled: readOnly || busy,
          onChange: event => setSelected(previous => ({ ...previous, [item.name]: event.target.value })) },
        versions.map(version => h('option', { key: version.version, value: version.version }, `${version.version}${version.prerelease ? ` · ${t('Pre-release')}` : ''}${version.deprecated ? ` · ${t('Deprecated')}` : ''}`))) : null,
        picked && !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setReview({ request: { name: item.name, version: picked.version } }) }, t('Review update')) : null)
    }),
    candidates.filter(bundle => bundle.update === 'git').map(bundle => {
      const draft = gitDraft[bundle.name] ?? {}
      return h('details', { key: bundle.name }, h('summary', null, t('Update from Git'), ' · ', bundle.name),
        h('input', { className: 'bt-input', 'aria-label': t('Target version'), placeholder: t('Target version'), value: draft.version ?? '', disabled: readOnly || busy,
          onChange: event => setGitDraft(previous => ({ ...previous, [bundle.name]: { ...draft, version: event.target.value } })) }),
        h('input', { className: 'bt-input', 'aria-label': t('Git source pinned to a full commit'), placeholder: t('Git source pinned to a full commit'), value: draft.spec ?? '', disabled: readOnly || busy,
          onChange: event => setGitDraft(previous => ({ ...previous, [bundle.name]: { ...draft, spec: event.target.value } })) }),
        !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !draft.version?.trim() || !draft.spec?.trim(),
          onClick: () => setReview({ request: { name: bundle.name, version: draft.version.trim(), spec: draft.spec.trim() } }) }, t('Review update')) : null)
    }),
    review ? h('div', { className: 'dsb-engine-install-approval', role: 'group', 'aria-label': t('Review update') },
      h('p', null, `${review.request.name} → ${review.request.version}`),
      review.request.spec ? h('code', null, review.request.spec) : null,
      review.packages ? h('p', { role: 'status' }, t('The following packages need to run install scripts: {packages}.', { packages: review.packages.join(', ') })) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || disabled || busy, onClick: () => { void install() } }, busy ? t('Installing…') : review.packages ? t('Allow scripts and update') : t('Confirm update')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { setReview(null); setError('') } }, t('Cancel'))) : null)
}
