import { randomUUID } from 'node:crypto'

import type { BrowserResponse, Log, NetworkEvent } from '@codebuff/common/browser-actions'

const MAX_WINDOW_EVENTS = 500
const MAX_EVENT_JSON_CHARS = 2_048

export class BrowserObservationWindow {
  private readonly stepId = randomUUID()
  private readonly consoleId = randomUUID()
  private readonly networkId = randomUUID()
  private readonly logs: Log[] = []
  private readonly networks: NetworkEvent[] = []
  private droppedLogs = 0
  private droppedNetwork = 0
  private readonly inFlight = new Set<string>()
  blockedRequests = 0

  constructor(readonly targetId: string, private readonly sessionId: string) {}

  log(event: Log) {
    if (this.logs.length >= MAX_WINDOW_EVENTS || JSON.stringify(event).length > MAX_EVENT_JSON_CHARS) this.droppedLogs++
    else this.logs.push(event)
  }

  network(event: NetworkEvent) {
    if (this.networks.length >= MAX_WINDOW_EVENTS || JSON.stringify(event).length > MAX_EVENT_JSON_CHARS) this.droppedNetwork++
    else this.networks.push(event)
  }

  track(method: string, requestId: unknown) {
    if (typeof requestId !== 'string') return
    if (method === 'Network.requestWillBeSent') {
      if (this.inFlight.size >= MAX_WINDOW_EVENTS) this.droppedNetwork++
      else this.inFlight.add(requestId)
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this.inFlight.delete(requestId)
    }
  }

  finish(sameObservedTarget: boolean): Pick<BrowserResponse, 'logs' | 'networkEvents' | 'observation'> {
    return {
      logs: this.logs.slice(), networkEvents: this.networks.slice(),
      observation: {
        stepId: this.stepId, sessionId: this.sessionId, targetId: this.targetId,
        status: sameObservedTarget && !this.droppedLogs && !this.droppedNetwork &&
          !this.inFlight.size && !this.blockedRequests ? 'complete' : 'partial',
        console: { id: this.consoleId, count: this.logs.length, dropped: this.droppedLogs },
        network: { id: this.networkId, count: this.networks.length, dropped: this.droppedNetwork, pending: this.inFlight.size },
      },
    }
  }
}
