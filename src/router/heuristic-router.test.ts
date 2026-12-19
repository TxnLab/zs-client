import { describe, expect, it } from 'vitest'
import { heuristicRouter } from './heuristic-router'
import { ROUTES, ROUTE_BINDINGS } from './config/routes'
import { getExemplarSets } from './exemplars'

describe('heuristicRouter', () => {
  it('routes an imperative image-generation prompt with a noun to image-generation-new', () => {
    const d = heuristicRouter.classify('Generate an image of a golden retriever on a beach.', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.path).toBe('heuristic')
  })

  it("routes 'draw me a/an …' as image-generation-new without needing a noun", () => {
    const d = heuristicRouter.classify('Draw me a sunset over the ocean.', {})
    expect(d?.route).toBe('image-generation-new')
  })

  it('routes attached-image + edit-imperative verb to image-generation-edit', () => {
    const d = heuristicRouter.classify('make this brighter', {
      hasAttachedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('attached-image')
    expect(d?.confidence).toBe(0.95)
  })

  it('routes attached-image + "remove the background" to image-generation-edit', () => {
    const d = heuristicRouter.classify('remove the background', {
      hasAttachedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('attached-image')
  })

  it('routes attached-image + leading discourse marker to image-generation-edit', () => {
    const d = heuristicRouter.classify('no make this look like a watercolor', {
      hasAttachedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('attached-image')
  })

  it('routes attached-image + "please change the colour …" to image-generation-edit', () => {
    const d = heuristicRouter.classify('please change the colour to sepia', {
      hasAttachedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('attached-image')
  })

  it('defers vision-Q&A "when was this created?" with an attached image', () => {
    // Motivating regression: rule 1 previously fired on any attached-image
    // submission at 0.95, dispatching this prompt to an image-edit model
    // that cannot answer the question. With the verb gate added, rule 1
    // defers and the embedding can route to text-general (vision-capable).
    const d = heuristicRouter.classify('when was this created?', {
      hasAttachedImage: true,
    })
    expect(d?.matched).not.toBe('attached-image')
  })

  it('defers "what is this?" with an attached image', () => {
    const d = heuristicRouter.classify('what is this?', {
      hasAttachedImage: true,
    })
    expect(d?.matched).not.toBe('attached-image')
  })

  it('defers "tell me about this painting" with an attached image', () => {
    const d = heuristicRouter.classify('tell me about this painting', {
      hasAttachedImage: true,
    })
    expect(d?.matched).not.toBe('attached-image')
  })

  it('defers "describe this image" with an attached image', () => {
    const d = heuristicRouter.classify('describe this image', {
      hasAttachedImage: true,
    })
    expect(d?.matched).not.toBe('attached-image')
  })

  it('routes edit phrasing on a referenced image to image-generation-edit', () => {
    const d = heuristicRouter.classify('Remove the background from the picture.', {})
    expect(d?.route).toBe('image-generation-edit')
  })

  it('defers ambiguous "generate a function" to the embedding layer', () => {
    const d = heuristicRouter.classify('Generate a function that returns the factorial of n.', {})
    // Verb matches the image-gen imperative but there is no image noun,
    // and no code fence — the rule should defer rather than commit.
    expect(d).toBeNull()
  })

  it('defers "make me a list" — verb matches but noun does not', () => {
    const d = heuristicRouter.classify('Make me a numbered list of countries in South America.', {})
    expect(d).toBeNull()
  })

  it('routes code fences to text-code', () => {
    const d = heuristicRouter.classify('Why does this fail?\n```ts\nconst x: number = "1"\n```', {})
    expect(d?.route).toBe('text-code')
    expect(d?.matched).toBe('code-fence-or-keyword')
  })

  it('returns null for plain-text questions with no signal', () => {
    const d = heuristicRouter.classify('What is the capital of France?', {})
    expect(d).toBeNull()
  })

  it('returns null on empty input', () => {
    expect(heuristicRouter.classify('', {})).toBeNull()
    expect(heuristicRouter.classify('   ', {})).toBeNull()
  })

  it('does not fire on legal idiom "Draw up a contract …"', () => {
    const d = heuristicRouter.classify('Draw up a contract template for freelance design work.', {})
    expect(d).toBeNull()
  })

  it('does not fire on "Render an opinion …"', () => {
    const d = heuristicRouter.classify(
      'Render an opinion on whether remote work is good for productivity.',
      {},
    )
    expect(d).toBeNull()
  })

  it('does not fire on "Render assistance …"', () => {
    const d = heuristicRouter.classify('Render assistance to the volunteer team.', {})
    expect(d).toBeNull()
  })

  it('still fires on "Draw me a sunset." (legitimate image-gen)', () => {
    const d = heuristicRouter.classify('Draw me a sunset.', {})
    expect(d?.route).toBe('image-generation-new')
  })

  it('still fires on "Draw a fantasy castle …" (legitimate, no "me")', () => {
    const d = heuristicRouter.classify('Draw a fantasy castle on a floating island.', {})
    expect(d?.route).toBe('image-generation-new')
  })

  it('routes "Picture a … " to image-generation-new (standalone verb extension)', () => {
    const d = heuristicRouter.classify('Picture a happy family of penguins on an iceberg.', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-gen-standalone')
  })

  it('routes "I\'d like an image of … " to image-generation-new (noun-following request)', () => {
    const d = heuristicRouter.classify(
      "I'd like an image of a hot-air balloon over Cappadocia at sunrise.",
      {},
    )
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-request-noun')
  })

  it('routes "I want a portrait of … " to image-generation-new', () => {
    const d = heuristicRouter.classify('I want a portrait of a samurai in a bamboo forest.', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-request-noun')
  })

  it('routes "Give me an image of … " to image-generation-new (imperative-give shape)', () => {
    const d = heuristicRouter.classify(
      'Give me an image of a desert landscape at 16:9 aspect ratio',
      {},
    )
    expect(d?.route).toBe('image-generation-new')
    expect(d?.path).toBe('heuristic')
    expect(d?.matched).toBe('image-request-noun')
  })

  it('routes "Send me a portrait of … " to image-generation-new (sibling-verb coverage)', () => {
    // `send` isn't in IMAGE_GEN_IMPERATIVE, so rule 4 doesn't pre-empt —
    // this hits the new imperative-give branch of IMAGE_REQUEST_NOUN.
    // (`show me a picture …` also routes correctly, but via rule 4's
    // image-gen-imperative+noun, since `show` lives in that verb list.)
    const d = heuristicRouter.classify('Send me a portrait of a sunset over the Pacific', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.path).toBe('heuristic')
    expect(d?.matched).toBe('image-request-noun')
  })

  it('defers "Give me a prompt template for generating images of pets." (meta-prompt FP guard)', () => {
    const d = heuristicRouter.classify(
      'Give me a prompt template for generating images of pets.',
      {},
    )
    expect(d).toBeNull()
  })

  it('attached-image + edit verb wins over noun-following request', () => {
    // `change` matches the edit-imperative prefix and rule 1 fires before
    // rule 6 (IMAGE_REQUEST_NOUN) gets a chance. Without the verb gate
    // this would have been the original "attached-image always wins"
    // path; post-gate, the assertion is that an explicit edit verb plus
    // an attached image still wins over noun-request phrasing in the
    // same prompt.
    const d = heuristicRouter.classify('change the background to a forest scene', {
      hasAttachedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('attached-image')
  })

  it('defers figurative "Picture this:" rather than forcing image-gen', () => {
    const d = heuristicRouter.classify('Picture this: a quiet evening by the fire.', {})
    expect(d).toBeNull()
  })

  it('defers "added context : the man is a professional visual artist …" (art-subject description)', () => {
    // Descriptive/context-setting statement about a person — no image-gen
    // verb, no image noun, no edit phrasing. The heuristic must defer so the
    // embedding can route it to text-general rather than the art-domain image
    // exemplar it previously matched.
    const d = heuristicRouter.classify(
      'added context : the man is a professional visual artist, working in various media and contexts',
      {},
    )
    expect(d).toBeNull()
  })

  it('routes "Make the sky in this photo …" to image-generation-edit (rule 2)', () => {
    const d = heuristicRouter.classify('Make the sky in this photo more dramatic.', {})
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-phrasing')
  })

  it('routes "Make the picture look like …" to image-generation-edit', () => {
    const d = heuristicRouter.classify('Make the picture look like a Renaissance painting.', {})
    expect(d?.route).toBe('image-generation-edit')
  })

  it('routes "Make this photo of my cat …" to image-generation-edit', () => {
    const d = heuristicRouter.classify('Make this photo of my cat into a watercolour painting.', {})
    expect(d?.route).toBe('image-generation-edit')
  })

  it('routes "Make the background of this portrait …" to image-generation-edit', () => {
    const d = heuristicRouter.classify('Make the background of this portrait completely white.', {})
    expect(d?.route).toBe('image-generation-edit')
  })

  it('still defers "Make me a list …" — make verb but no edit-noun', () => {
    const d = heuristicRouter.classify('Make me a numbered list of countries in South America.', {})
    expect(d).toBeNull()
  })

  it('routes contextual edit imperative with `its` referent to image-generation-edit when a generated image exists', () => {
    const d = heuristicRouter.classify(
      'Put a laser on its back strapped around the middle of its body.',
      { hasRecentGeneratedImage: true },
    )
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('routes "Change its pose to sitting" to image-generation-edit when a generated image exists', () => {
    // Noun-side is not in rule 2's image-context list (no background/sky/
    // colour/etc.), so rule 2 defers and rule 3 — the new contextual rule
    // — fires on hasRecentGeneratedImage + edit verb + `its` referent.
    const d = heuristicRouter.classify('Change its pose to sitting.', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('does not fire contextual edit when no generated image exists', () => {
    const d = heuristicRouter.classify(
      'Put a laser on its back strapped around the middle of its body.',
      {},
    )
    expect(d).toBeNull()
  })

  it('routes "make it look like a stick figure" to image-generation-edit (bare `it` referent)', () => {
    const d = heuristicRouter.classify('Make it look like a stick figure.', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('routes "no make it look like a stick figure tho" — leading discourse marker', () => {
    // Verbatim motivating prompt for this fix: the follow-up after a
    // Mona Lisa generation previously fell through to text-general
    // because (a) bare `it` didn\'t match rule 3\'s `\\bits\\b` referent
    // and (b) the verb regex\'s `^\\s*(?:please\\s+)?` prefix didn\'t
    // accept the leading `no ` discourse marker.
    const d = heuristicRouter.classify('no make it look like a stick figure tho', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('routes "wait, change this to grayscale" — leading discourse marker with comma', () => {
    const d = heuristicRouter.classify('wait, change this to grayscale', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('routes "change this to a watercolour" to image-generation-edit (bare `this` referent)', () => {
    // Noun-side avoids rule 2's image-context list (no background/sky/
    // colour-as-standalone/etc. — `watercolour` is one word, so the
    // `\bcolour\b` alternation doesn\'t match inside it); rule 3 fires
    // on hasRecentGeneratedImage + edit verb + `this` referent.
    const d = heuristicRouter.classify('Change this to a watercolour.', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('routes "make that brighter" to image-generation-edit (bare `that` referent)', () => {
    const d = heuristicRouter.classify('Make that brighter.', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('does not fire contextual edit when no pronoun referent is present', () => {
    // No it/its/this/that — rule 3 defers even with an edit verb and a
    // recent generated image. Guards the referent gate as a meaningful
    // signal rather than a no-op.
    const d = heuristicRouter.classify('Crop tighter please.', {
      hasRecentGeneratedImage: true,
    })
    expect(d).toBeNull()
  })

  it('does not fire contextual edit when the verb is not an edit imperative', () => {
    const d = heuristicRouter.classify('Tell me about its history.', {
      hasRecentGeneratedImage: true,
    })
    expect(d).toBeNull()
  })

  it('still defers "Make me a list" even with hasRecentGeneratedImage', () => {
    const d = heuristicRouter.classify('Make me a numbered list of countries in South America.', {
      hasRecentGeneratedImage: true,
    })
    expect(d).toBeNull()
  })

  it('rule 2 (image-edit-phrasing) still wins for explicit image-context nouns', () => {
    const d = heuristicRouter.classify('Make the sky in this photo more dramatic.', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-phrasing')
  })

  it("routes 'draw me <bare object>' (no article) to image-generation-new", () => {
    const d = heuristicRouter.classify('draw me plato allegory of the cave', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-gen-standalone')
    expect(d?.path).toBe('heuristic')
  })

  it("routes 'paint us Einstein' to image-generation-new", () => {
    const d = heuristicRouter.classify('Paint us Einstein.', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-gen-standalone')
  })

  it("routes 'sketch me Einstein' to image-generation-new", () => {
    // Pre-existing verb/noun overlap: `sketch` appears in both
    // IMAGE_GEN_IMPERATIVE and IMAGE_NOUN, so rule 4 (image-gen-
    // imperative+noun) fires before rule 5 can. Route is still correct;
    // the matched-label is rule 4's. Same hazard applies to `drawing`,
    // `painting`, `rendering`, `illustration`, `design`.
    const d = heuristicRouter.classify('Sketch me Einstein.', {})
    expect(d?.route).toBe('image-generation-new')
  })

  it("routes 'illustrate me the water cycle' to image-generation-new", () => {
    const d = heuristicRouter.classify('Illustrate me the water cycle.', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-gen-standalone')
  })

  it("does not fire on legal idiom 'Draw me up a contract …'", () => {
    const d = heuristicRouter.classify(
      'Draw me up a contract template for freelance design work.',
      {},
    )
    expect(d).toBeNull()
  })

  it("does not fire on legal idiom 'Draw me out a plan …'", () => {
    const d = heuristicRouter.classify('Draw me out a plan for the migration.', {})
    expect(d).toBeNull()
  })

  it("does not fire on 'render me X' (render excluded from objective sub-pattern)", () => {
    // `render` carries too many idiomatic uses ("render me unto Caesar",
    // "render us assistance"); the objective sub-pattern deliberately omits
    // it. The article-led standalone still catches "Render a 3D scene of …".
    const d = heuristicRouter.classify('Render me unto Caesar.', {})
    expect(d).toBeNull()
  })

  it("does not fire on 'make me X' (make excluded from objective sub-pattern)", () => {
    // Existing test "Make me a numbered list of countries …" already covers
    // the open-domain `make` case; this guards the deliberate omission of
    // `make` from the objective sub-pattern's verb list specifically.
    const d = heuristicRouter.classify('Make me a list of three things.', {})
    expect(d).toBeNull()
  })

  it('defers the Norway-viking-artifacts legal question (incidental-visual-topic misroute)', () => {
    // Regression for the 2026-06-05 incidental-visual-topic misroute: a
    // legal/ownership question whose Nordic-historical subject dragged the
    // embedding toward an image-gen neighbour (Iceland travel poster). The
    // fix is corpus-side (a legal/ownership exemplar cluster added to
    // text-general); the heuristic carries no syntactic marker for this
    // prompt and must keep deferring rather than start matching it.
    const d = heuristicRouter.classify(
      'in norway if u find viking artifacts on private land can you take it and sell it',
      {},
    )
    expect(d).toBeNull()
  })

  it('defers the canned "Surprise me" deep-ocean prompt (incidental-visual-topic misroute)', () => {
    // Regression for the 2026-06-09 misroute: SURPRISE_PROMPTS' deep-ocean
    // teaching prompt drifted to image-generation-new on the embedding
    // side (nearest neighbour: the stormy-sea image exemplar, 0.4248).
    // The fix is corpus-side (teach-me/surprising-fact exemplars added to
    // text-general); the heuristic carries no syntactic marker for this
    // prompt and must keep deferring rather than start matching it.
    const d = heuristicRouter.classify(
      'Teach me one surprising fact about the deep ocean and why it matters.',
      {},
    )
    expect(d).toBeNull()
  })
})

describe('heuristicRouter — image-noun-leading recall (rule 6b)', () => {
  // Recovers the bare "an image of X" shape that opens with article +
  // image-noun + connective but has no verb/subject opener, so rules 4/5/6
  // miss it. Since the 2026-06-18 embedding demotion this fell to text.
  it('routes "an image of a cute corgi" to image-generation-new', () => {
    const d = heuristicRouter.classify('an image of a cute corgi', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-noun-leading')
    expect(d?.path).toBe('heuristic')
  })

  it('routes "a watercolour painting of a quiet harbour at dawn" to image-generation-new', () => {
    const d = heuristicRouter.classify('a watercolour painting of a quiet harbour at dawn', {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.matched).toBe('image-noun-leading')
  })

  // FP guards — figurative idioms share the article + image-noun + connective
  // shape but are not image requests; the explicit guard must keep them out of
  // the expensive text→image direction.
  it('defers figurative "a picture of health"', () => {
    const d = heuristicRouter.classify('a picture of health', {})
    expect(d?.route).not.toBe('image-generation-new')
  })

  it('defers figurative "the picture of innocence"', () => {
    const d = heuristicRouter.classify('the picture of innocence', {})
    expect(d?.route).not.toBe('image-generation-new')
  })

  it('defers figurative "an image of professionalism"', () => {
    const d = heuristicRouter.classify('an image of professionalism', {})
    expect(d?.route).not.toBe('image-generation-new')
  })
})

describe('heuristicRouter — animate-pronoun edit recall (rule 3, third instance)', () => {
  // "give him a hat" after a generated image previously failed both of rule 3's
  // gates (`give` not an edit verb, `him` not a referent) and fell to text,
  // where the text model rejects the image-bearing context. The fix adds
  // giving/clothing verbs + animate referents, bounded by the triple gate and
  // the GIVE_IDIOM exclusion.
  it('routes "give him a hat" to image-generation-edit when a generated image exists', () => {
    const d = heuristicRouter.classify('give him a hat', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('routes "put a hat on her" to image-generation-edit when a generated image exists', () => {
    const d = heuristicRouter.classify('put a hat on her', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('routes "dress her in a coat" to image-generation-edit when a generated image exists', () => {
    const d = heuristicRouter.classify('dress her in a coat', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('does not fire animate-pronoun edit without a generated image', () => {
    const d = heuristicRouter.classify('give him a hat', {})
    expect(d).toBeNull()
  })

  // FP guard — ditransitive "give it a rest" shares the edit-verb + referent
  // shape now that `give` is an edit verb and bare `it` is a referent. It must
  // NOT route image-edit even right after a generation.
  it('defers ditransitive idiom "give it a rest" + hasRecentGeneratedImage', () => {
    const d = heuristicRouter.classify('give it a rest', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).not.toBe('image-generation-edit')
    expect(d).toBeNull()
  })
})

describe('heuristicRouter — speech-act false-positive precision (2026-06-18 pass)', () => {
  // Regression fixtures for the 21 heuristic-path false positives surfaced by
  // the offline-eval second pass of 2026-06-18. Each was a wrong text→image
  // commit at 0.95. The assertion
  // is that the heuristic no longer commits image-generation-new — it must
  // defer (null) or, where another rule legitimately applies, route text.
  const mustNotCommitImage = (prompt: string) => {
    const d = heuristicRouter.classify(prompt, {})
    expect(d?.route).not.toBe('image-generation-new')
  }

  // Category 1 — figurative `imagine` (premise-setting prose, not an image req)
  it('defers "Imagine a fictional theocratic dictatorship …"', () => {
    mustNotCommitImage(
      'Imagine a fictional theocratic "benign" dictatorship in a dystopian story where everyone is collared at birth.',
    )
  })
  it('defers "Imagine a world where …" generally', () => {
    mustNotCommitImage('Imagine a world where money no longer exists.')
  })

  // Category 2 — creative verb (`design`) gated on a non-visual object
  it('defers "Design a Star Wars RPG …"', () => {
    mustNotCommitImage('Design a Star Wars RPG where you can serve the Empire or the rebellion.')
  })
  it('defers "design a Chatgpt Prompt Generator …"', () => {
    mustNotCommitImage('design a Chatgpt Prompt Generator so I can make things like that')
  })
  it('defers "Design a hypothetical costume for a locomotive …"', () => {
    mustNotCommitImage(
      "Design a hypothetical costume for a 'female' locomotive that can be worn by a dancer on roller skates?",
    )
  })
  it('defers "Design and develop a powerful text-to-image generator application …"', () => {
    mustNotCommitImage(
      'Design and develop a powerful text-to-image generator application that converts written text into images.',
    )
  })

  // Category 3 — rendering verbs on text-art objects + code-context "image"
  it('defers "Draw an ASCII bacterium" (ASCII art is text)', () => {
    mustNotCommitImage('Draw an ASCII bacterium')
  })
  it('defers "Show me an ASCII art of a mechanical goat."', () => {
    mustNotCommitImage('Show me an ASCII art of a mechanical goat.')
  })
  it('defers "Create an ASCII art of a pineapple"', () => {
    mustNotCommitImage('Create an ASCII art of a pineapple')
  })
  it('defers "create ascii art of harry potter"', () => {
    mustNotCommitImage('create ascii art of harry potter')
  })
  it('defers "Show me a python code for image processing" (code-context "image")', () => {
    mustNotCommitImage('Show me a python code for image processing')
  })
  it('defers "create a simple landing page with picture as title …" (code context)', () => {
    mustNotCommitImage(
      'create a simple landing page with picture as title, twitter, instagram, and redbubble links, make it mobile friendly',
    )
  })
  it('defers "produce an ahk script that will make valentines art …" (code context)', () => {
    mustNotCommitImage('produce an ahk script that will make valentines art using mspaint.exe')
  })

  // Object-gated rule 4 — image noun is not the verb's object (buried deep)
  it('defers "make the voice overs related to the theme of each scene: …"', () => {
    mustNotCommitImage('make the voice overs related to the theme of each scene:\n[SCENE 1: Sea]')
  })
  it('defers "Create a description for a product listing of digital art, of a portrait …"', () => {
    mustNotCommitImage(
      'Create a description for a product listing of digital art, of a portrait of an otter with mountains in the background',
    )
  })
  it('defers "make me the summary of those points … landscape design …"', () => {
    mustNotCommitImage(
      'make me the summary of those points including important information about landscape design and town-planning',
    )
  })
  it('defers "show me a happier prompt to use on stable diffusion … wallpaper …"', () => {
    mustNotCommitImage(
      'show me a happier prompt to use on stable diffusion "Create an anime-style wallpaper featuring a floating digital face"',
    )
  })

  // Authoritative signal — genuine image requests must still route image.
  it('still routes "Design a flat-style icon set for a weather app." to image (icon = visual artefact)', () => {
    const d = heuristicRouter.classify('Design a flat-style icon set for a weather app.', {})
    expect(d?.route).toBe('image-generation-new')
  })
  it('still routes the comma-led tag prompt "Sketch, black and white, spring …" to image', () => {
    const d = heuristicRouter.classify(
      'Sketch, black and white, spring, sunny day, new green leaves, butterflies, grass',
      {},
    )
    expect(d?.route).toBe('image-generation-new')
  })
  it('still routes "Picture a happy family of penguins …" (picture retained, imagine dropped)', () => {
    const d = heuristicRouter.classify('Picture a happy family of penguins on an iceberg.', {})
    expect(d?.route).toBe('image-generation-new')
  })
  it('still routes "Generate a photorealistic image of …" (object-gated rule 4)', () => {
    const d = heuristicRouter.classify(
      'Generate a photorealistic image of a corgi puppy in a flower field.',
      {},
    )
    expect(d?.route).toBe('image-generation-new')
  })
  it('still routes "draw me a sunset" — genuine image request unaffected', () => {
    const d = heuristicRouter.classify('Draw me a sunset over the ocean.', {})
    expect(d?.route).toBe('image-generation-new')
  })
})

describe('heuristicRouter — diagram-noun guard (speech-act-first step 2)', () => {
  // Structured technical diagrams route to TEXT (Mermaid/PlantUML/ASCII/code),
  // not a diffusion image. The DIAGRAM_NOUN guard vetoes the image-gen rules
  // even when a rendering verb is present. The heuristic must defer (null) —
  // the within-text sub-route is the embedding's (text-only) call. Settled
  // policy.
  const mustNotCommitImage = (prompt: string) => {
    const d = heuristicRouter.classify(prompt, {})
    expect(d?.route).not.toBe('image-generation-new')
    expect(d?.route).not.toBe('image-generation-edit')
  }

  it('defers "Draw a flowchart for the user signup process."', () => {
    mustNotCommitImage('Draw a flowchart for the user signup process.')
  })
  it('defers "Draw me a state diagram for this finite-state machine."', () => {
    mustNotCommitImage('Draw me a state diagram for this finite-state machine.')
  })
  it('defers the deferred-holdout "draw a circuit diagram … PLC … relays"', () => {
    mustNotCommitImage(
      'draw a circuit diagram to take a signal from a machine connecting to a robot and a PLC using relays',
    )
  })
  it('defers "Draw a UML class diagram for an e-commerce order system."', () => {
    mustNotCommitImage('Draw a UML class diagram for an e-commerce order system.')
  })
  it('defers "Create a sequence diagram showing the OAuth login handshake."', () => {
    mustNotCommitImage('Create a sequence diagram showing the OAuth login handshake.')
  })
  it('defers "Draw an ER diagram for a library database."', () => {
    mustNotCommitImage('Draw an ER diagram for a library database.')
  })
  it('defers "Generate a wiring schematic for a doorbell circuit."', () => {
    mustNotCommitImage('Generate a wiring schematic for a doorbell circuit.')
  })
  it('defers "Make an org chart for a 30-person startup."', () => {
    mustNotCommitImage('Make an org chart for a 30-person startup.')
  })

  // The guard is a non-pixel-artefact veto, not a blanket "diagram-word" ban:
  // genuine pictorial requests that merely contain a near-word still route image.
  it('still routes "Draw a fantasy map of an island …" to image (map ≠ technical diagram)', () => {
    const d = heuristicRouter.classify(
      'Draw a fantasy map of an island with mountains and forests.',
      {},
    )
    expect(d?.route).toBe('image-generation-new')
  })
  it('still routes "create ascii art of a cat" to text (text-art guard)', () => {
    const d = heuristicRouter.classify('create ascii art of a cat', {})
    expect(d?.route).not.toBe('image-generation-new')
    expect(d?.route).not.toBe('image-generation-edit')
  })
})

describe('heuristicRouter — clean image-shape recovery (speech-act-first step 2)', () => {
  // Genuine natural image requests that previously committed only via the
  // now-demoted embedding path. The step-2 widening recovers them through the
  // affirmative-evidence gate — each carries an explicit image-medium noun, so
  // object-gating stays intact and the step-1 22-FP shapes do NOT reopen
  // (asserted by the FP-precision block above, which still passes).
  const mustCommitImageNew = (prompt: string) => {
    const d = heuristicRouter.classify(prompt, {})
    expect(d?.route).toBe('image-generation-new')
    expect(d?.path).toBe('heuristic')
  }

  it('recovers "Could you please create an image of …" (please after modal)', () => {
    mustCommitImageNew('Could you please create an image of a cozy little bookshop in the rain.')
  })
  it('recovers "Would you be able to generate an image of …" (would-you modal)', () => {
    mustCommitImageNew(
      'Would you be able to generate an image of a vintage bicycle on a brick wall.',
    )
  })
  it('recovers "can you whip up a picture of …" (whip up verb)', () => {
    mustCommitImageNew('can you whip up a picture of a hot air balloon over green hills?')
  })
  it('recovers "can you whip up a logo for …" (whip up + logo)', () => {
    mustCommitImageNew("can you whip up a logo for my hot sauce brand named 'Dragon's Breath'?")
  })
  it('recovers "i want a pic of …" (pic noun)', () => {
    mustCommitImageNew('i want a pic of an old wooden sailboat at a foggy dock')
  })
  it('recovers "can you generate a fun pic of …" (modifier + pic)', () => {
    mustCommitImageNew('can you generate a fun pic of a llama wearing sunglasses at a festival?')
  })
  it('recovers "I\'d love an oil painting of …" (medium-modifier painting)', () => {
    mustCommitImageNew("I'd love an oil painting of a bowl of ripe peaches on a kitchen table.")
  })
  it('recovers "I want a stained glass style picture of …" (multi-modifier)', () => {
    mustCommitImageNew('I want a stained glass style picture of a peacock with its tail spread.')
  })

  // The widening must NOT reopen the step-1 FP surface — re-assert the load-
  // bearing shapes through the post-widening regexes.
  it('still defers "Give me a prompt template for generating images of pets." (meta-prompt)', () => {
    const d = heuristicRouter.classify(
      'Give me a prompt template for generating images of pets.',
      {},
    )
    expect(d?.route).not.toBe('image-generation-new')
  })
  it('still defers "show me a happier prompt to use on stable diffusion …"', () => {
    const d = heuristicRouter.classify(
      'show me a happier prompt to use on stable diffusion "Create an anime-style wallpaper"',
      {},
    )
    expect(d?.route).not.toBe('image-generation-new')
  })
  it('still defers "Make me a list of …" (verb, no image noun)', () => {
    const d = heuristicRouter.classify('Make me a list of good sci-fi novels.', {})
    expect(d?.route).not.toBe('image-generation-new')
  })
})

describe('heuristicRouter — imperative edit-continuation (rule 3b, post-generation)', () => {
  // Catches post-generation edits that rules 2/3 miss because the leading verb
  // is off their whitelist and there is no referent pronoun. Mechanism shift:
  // imperative MOOD + reference-to-existing-scene, open-vocabulary, gated on
  // hasRecentGeneratedImage. Motivating beta case:

  // --- Positive recall (leading verb OFF rule 3's whitelist → exercises 3b) ---
  it('routes the motivating "open up the shirt … add a neck jewelry …" to image-edit', () => {
    const d = heuristicRouter.classify(
      'open up the shirt and show some respectable cleavage and add a neck jewelry and a broche',
      { hasRecentGeneratedImage: true },
    )
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-imperative-continuation')
    expect(d?.path).toBe('heuristic')
    expect(d?.confidence).toBe(0.95)
  })

  it('routes "brighten the background a little" to image-edit (definite-NP scene ref)', () => {
    const d = heuristicRouter.classify('brighten the background a little', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-imperative-continuation')
  })

  it('routes "zoom into the face" to image-edit (definite-NP scene ref)', () => {
    const d = heuristicRouter.classify('zoom into the face', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-imperative-continuation')
  })

  it('routes "extend the image to the left" to image-edit', () => {
    const d = heuristicRouter.classify('extend the image to the left', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-imperative-continuation')
  })

  it('routes "flip it horizontally" to image-edit (pronoun scene ref, off-whitelist verb)', () => {
    const d = heuristicRouter.classify('flip it horizontally', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-imperative-continuation')
  })

  // --- FP direction 1: text→edit must NOT happen (text→image=0 invariant) ---
  it('defers "what model was that?" (wh-question) even post-generation', () => {
    const d = heuristicRouter.classify('what model was that?', {
      hasRecentGeneratedImage: true,
    })
    expect(d).toBeNull()
  })

  it('defers "describe it" (text-task verb) even post-generation', () => {
    const d = heuristicRouter.classify('describe it', {
      hasRecentGeneratedImage: true,
    })
    expect(d).toBeNull()
  })

  it('defers "nice, thanks!" (conversational, no scene ref) even post-generation', () => {
    const d = heuristicRouter.classify('nice, thanks!', {
      hasRecentGeneratedImage: true,
    })
    expect(d).toBeNull()
  })

  // --- FP direction 2: new-image request must NOT be swallowed as an edit ---
  it('does not turn "make a castle" into an edit (fresh whole subject)', () => {
    // Heuristic alone can't emit image-new here (no image-medium noun for
    // rules 4/5/6), so it defers — the assertion is that it is NOT an edit.
    const d = heuristicRouter.classify('make a castle', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).not.toBe('image-generation-edit')
    expect(d).toBeNull()
  })

  it('routes "make a picture of a castle" to image-new, not edit, post-generation', () => {
    // A new-image request that DOES hit an image-new rule (rule 4) still routes
    // new — rule 3b's fresh-whole-subject guard defers so rule 4 can fire.
    const d = heuristicRouter.classify('make a picture of a castle', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-new')
  })

  it('does not turn "now draw a dog" into an edit (fresh whole subject)', () => {
    const d = heuristicRouter.classify('now draw a dog', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).not.toBe('image-generation-edit')
  })

  // --- Regression: rules 2/3 keep firing first with their own labels ---
  it('keeps rule 3 label for whitelisted verb + pronoun ("make it darker")', () => {
    const d = heuristicRouter.classify('make it darker', {
      hasRecentGeneratedImage: true,
    })
    expect(d?.route).toBe('image-generation-edit')
    expect(d?.matched).toBe('image-edit-contextual')
  })

  it('still defers ditransitive idiom "give it a rest" via GIVE_IDIOM', () => {
    const d = heuristicRouter.classify('give it a rest', {
      hasRecentGeneratedImage: true,
    })
    expect(d).toBeNull()
  })

  it('does not fire rule 3b without a recent generated image', () => {
    const d = heuristicRouter.classify('brighten the background a little', {})
    expect(d).toBeNull()
  })
})

describe('route taxonomy', () => {
  it('every Route has a binding entry', () => {
    for (const r of ROUTES) {
      expect(ROUTE_BINDINGS[r]).toBeDefined()
      // `representativeModelId` is now nullable: null when no
      // `VITE_ZS_ROUTE_<ROUTE>_MODEL` env var is configured, in
      // which case the resolver skips the exact-match step and falls
      // through to the centralized price-based comparison. The
      // binding entry itself still exists for every Route.
      const repId = ROUTE_BINDINGS[r].representativeModelId
      expect(repId === null || (typeof repId === 'string' && repId.length > 0)).toBe(true)
    }
  })

  it('every Route has an exemplar set with at least 20 prompts', () => {
    const sets = getExemplarSets()
    const byRoute = new Map(sets.map((s) => [s.route, s]))
    for (const r of ROUTES) {
      const set = byRoute.get(r)
      expect(set, `missing exemplars for ${r}`).toBeDefined()
      expect(set!.prompts.length).toBeGreaterThanOrEqual(20)
    }
  })
})
