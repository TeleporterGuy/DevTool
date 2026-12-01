import { canMoveToServer } from '../../../shared/project-move'
import { isEphemeralProject, type Project } from '../../../shared/types'
import type { MoveEndpoint } from '../../../shared/host-move'

/**
 * Whether a project's menus offer Move to…: a project in a folder on this Mac
 * or on a DevTool server, or an SSH project (onto the server on its machine).
 * A custom shell or a tunnel has no folder to move; an ad-hoc project goes
 * with its folder.
 */
export function canOfferMove(project: Project): boolean {
  if (isEphemeralProject(project)) return false
  if (project.ssh) return canMoveToServer(project)
  if (project.shellCommand || project.tunnel) return false
  return !!project.directory
}

/** One key per host: `local`, `server:<id>`. */
export function endpointKey(endpoint: MoveEndpoint): string {
  return endpoint.kind === 'local' ? 'local' : `server:${endpoint.serverId}`
}
