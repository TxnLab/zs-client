// Composite-router tests focused on the conversation-state route
// eligibility filter. The veto branch is exercised by injecting stubs
// for both the heuristic and embedding layers; no real worker is
// spawned. The heuristic and embedding layers each have their own
// dedicated unit tests; this file exists to assert the composite's
// wiring around `candidateRoutesFor`.

import { describe, expect, it } from 'vitest'
import { CompositeRouter } from './router'
import type { ConversationState, HeuristicLayer, RouteDecision } from './types'
import type { Route } from './config/routes'
import type { EmbeddingRouter, EmbeddingRouteOptions } from './embedding-router'

class StubHeuristic implements HeuristicLayer {
  constructor(private readonly decision: RouteDecision | null) {}
  classify(_prompt: string, _context: ConversationState): RouteDecision | null {
    void _prompt
    void _context
    return this.decision
  }
}

class StubEmbedding {
  public lastEligibleRoutes: Set<Route> | undefined = undefined
  public called = false
  constructor(private readonly decision: RouteDecision) {}
  async route(
    _prompt: string,
    _context: ConversationState,
    opts?: EmbeddingRouteOptions,
  ): Promise<RouteDecision> {
    void _prompt
    void _context
    this.called = true
    this.lastEligibleRoutes = opts?.eligibleRoutes
    return this.decision
  }
  ensureWarm(): Promise<void> {
    return Promise.resolve()
  }
  preload(): Promise<void> {
    return Promise.resolve()
  }
  terminate(): void {}
  getMetrics(): never {
    return {} as never
  }
}

function makeRouter(heuristic: HeuristicLayer, embedding: StubEmbedding) {
  return new CompositeRouter({
    heuristic,
    embedding: embedding as unknown as EmbeddingRouter,
  })
}

describe('CompositeRouter eligibility filter', () => {
  it('passes heuristic decisions to an eligible route through unchanged', async () => {
    const heuristic = new StubHeuristic({
      route: 'image-generation-edit',
      confidence: 0.95,
      path: 'heuristic',
      matched: 'attached-image',
    })
    const embedding = new StubEmbedding({
      route: 'text-general',
      confidence: 0,
      path: 'fallback',
      matched: null,
    })
    const r = makeRouter(heuristic, embedding)
    const decision = await r.route('anything', { hasAttachedImage: true })
    expect(decision.route).toBe('image-generation-edit')
    expect(decision.path).toBe('heuristic')
    expect(embedding.called).toBe(false)
  })

  it('vetoes heuristic decisions to image-generation-edit when no image exists, defers to embedding', async () => {
    const heuristic = new StubHeuristic({
      route: 'image-generation-edit',
      confidence: 0.95,
      path: 'heuristic',
      matched: 'image-edit-phrasing',
    })
    const embedding = new StubEmbedding({
      route: 'text-general',
      confidence: 0.6,
      path: 'embedding',
      matched: 'something',
    })
    const r = makeRouter(heuristic, embedding)
    const decision = await r.route('Remove the background from the picture.', {})
    expect(decision.route).toBe('text-general')
    expect(decision.path).toBe('embedding')
    expect(embedding.called).toBe(true)
    expect(embedding.lastEligibleRoutes?.has('image-generation-edit')).toBe(false)
  })

  it('passes the eligibility set to embedding when heuristic returns null', async () => {
    const heuristic = new StubHeuristic(null)
    const embedding = new StubEmbedding({
      route: 'text-general',
      confidence: 0.7,
      path: 'embedding',
      matched: 'a',
    })
    const r = makeRouter(heuristic, embedding)
    await r.route('What is mitosis?', {})
    expect(embedding.lastEligibleRoutes?.has('image-generation-edit')).toBe(false)
    expect(embedding.lastEligibleRoutes?.has('image-generation-new')).toBe(false)
    expect(embedding.lastEligibleRoutes?.has('text-general')).toBe(true)
    expect(embedding.lastEligibleRoutes?.has('text-code')).toBe(true)
    expect(embedding.lastEligibleRoutes?.has('text-reasoning')).toBe(true)
  })

  it('forwards text-only candidates to the embedding even when an image is attached', async () => {
    // Speech-act-first step 2: an attached image makes image-generation-edit
    // structurally eligible for a *heuristic* commit, but the embedding still
    // never receives an image route — affirmative image evidence is the
    // heuristic's job, not the embedding's topical nearest-neighbour.
    const heuristic = new StubHeuristic(null)
    const embedding = new StubEmbedding({
      route: 'text-general',
      confidence: 0.7,
      path: 'embedding',
      matched: 'a',
    })
    const r = makeRouter(heuristic, embedding)
    await r.route('What is depicted here?', { hasAttachedImage: true })
    expect(embedding.lastEligibleRoutes?.has('image-generation-edit')).toBe(false)
    expect(embedding.lastEligibleRoutes?.has('image-generation-new')).toBe(false)
    expect(embedding.lastEligibleRoutes?.has('text-general')).toBe(true)
  })

  it('commits a heuristic image-generation-new hit without consulting the embedding', async () => {
    // The affirmative-evidence gate: an image route commits only via the
    // heuristic, and image-generation-new is always structurally eligible.
    const heuristic = new StubHeuristic({
      route: 'image-generation-new',
      confidence: 0.95,
      path: 'heuristic',
      matched: 'image-gen-standalone',
    })
    const embedding = new StubEmbedding({
      route: 'text-general',
      confidence: 0,
      path: 'fallback',
      matched: null,
    })
    const r = makeRouter(heuristic, embedding)
    const decision = await r.route('Draw me a dragon.', {})
    expect(decision.route).toBe('image-generation-new')
    expect(decision.path).toBe('heuristic')
    expect(embedding.called).toBe(false)
  })
})
