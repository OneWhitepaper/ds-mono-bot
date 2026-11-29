import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const GOAL_PATCH_NAME = 'goal.patch.yml'

// Older desktop launches wrote an overlay disabling native goals in every preset.
// Ordinary Agent sessions now use DSH goals; Bot and group scopes guard their own goals.
export function reconcileGoal(profile) {
  rmSync(join(dirname(profile.dir), GOAL_PATCH_NAME), { force: true })
  return []
}
