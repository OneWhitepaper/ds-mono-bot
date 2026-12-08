import { MOMO_COPY } from './momo-copy.js'
import { ACCOUNT_COPY } from './account-copy.js'
import { AGENT_WORK_COPY } from './agent-work.js'
import { TRAJECTORY_COPY } from './trajectory-copy.js'
import { IMAGE_GENERATION_COPY } from './image-generation-copy.js'

export const localeCopy = lang => ({ ...MOMO_COPY[lang], ...AGENT_WORK_COPY[lang], ...ACCOUNT_COPY[lang], ...TRAJECTORY_COPY[lang], ...IMAGE_GENERATION_COPY[lang] })
