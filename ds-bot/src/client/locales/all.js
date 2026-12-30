// Eagerly registers all bundled locales for single-file consumers (DSH plugin client.js)
// and synchronous test suites. Desktop app builds skip this file and load locales on demand.
import { registerLocalePack } from '../i18n.js'
import { COPY as COPY_ZH, HOST_ERRORS, LOCAL_AGENT_HOST_ERRORS, ZH } from './zh.js'
import { COPY as COPY_ZH_TW, convertDict, convertHostErrors, toTraditional } from './zh-tw.js'
import { COPY as COPY_JA, DSH_JA, HOST_ERRORS_JA, JA } from './ja.js'
import { COPY as COPY_KO, DSH_KO, HOST_ERRORS_KO, KO } from './ko.js'
import { COPY as COPY_ES, DSH_ES, HOST_ERRORS_ES, ES } from './es.js'
import { COPY as COPY_FR, DSH_FR, HOST_ERRORS_FR, FR } from './fr.js'
import { COPY as COPY_DE, DSH_DE, HOST_ERRORS_DE, DE } from './de.js'

registerLocalePack('zh', { dict: ZH, hostErrors: HOST_ERRORS, localAgentHostErrors: LOCAL_AGENT_HOST_ERRORS, copy: COPY_ZH })
registerLocalePack('zh-TW', {
  dict: convertDict(ZH),
  copy: COPY_ZH_TW,
  hostErrors: convertHostErrors(HOST_ERRORS),
  localAgentHostErrors: convertHostErrors(LOCAL_AGENT_HOST_ERRORS),
  convertDict,
  toTraditional,
})
registerLocalePack('ja', { dict: JA, hostErrors: HOST_ERRORS_JA, dsh: DSH_JA, copy: COPY_JA })
registerLocalePack('ko', { dict: KO, hostErrors: HOST_ERRORS_KO, dsh: DSH_KO, copy: COPY_KO })
registerLocalePack('es', { dict: ES, hostErrors: HOST_ERRORS_ES, dsh: DSH_ES, copy: COPY_ES })
registerLocalePack('fr', { dict: FR, hostErrors: HOST_ERRORS_FR, dsh: DSH_FR, copy: COPY_FR })
registerLocalePack('de', { dict: DE, hostErrors: HOST_ERRORS_DE, dsh: DSH_DE, copy: COPY_DE })
