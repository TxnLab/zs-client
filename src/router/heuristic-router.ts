// A cheap front door before the embedding classifier, settling unambiguous
// prompts for free. Pure: no model load, no I/O. Return `null` rather than
// commit a low-confidence guess. Conversation state is checked BEFORE keyword
// rules, so an attached image plus edit phrasing beats a generic "draw". Each
// rule's name is its decision's `matched`, shown on /dev/router.

import type { HeuristicLayer, RouteDecision } from './types.ts'

const HEURISTIC_CONFIDENCE = 0.95

// Image nouns lock the route to image-generation-new when they sit in the
// verb's object slot — the alternation lives inline in IMAGE_GEN_VERB_OBJECT
// below (object-gated rule 4). `design` is not a noun there: it matched itself
// as its own object ("Design a Star Wars RPG" fired at 0.95). `icon` keeps
// "Design a flat-style icon set" routing to image.

// Text-art and code-context guards. ASCII / text art is a text artefact ("draw
// an ASCII bacterium", "create ascii art of harry potter"), and coding prompts
// use "image" as a domain noun ("python code for image processing", "produce an
// ahk script that will make valentines art"). Neither is an image-generation
// request, so both suppress the image-gen rules (4/5/6) below. `app` is
// deliberately excluded from CODE_CONTEXT so "icon set for a weather app" still
// routes image.
const TEXT_ART = /\bascii\b|\b(?:ansi|unicode|text)[\s-]*art\b/i
// A diffusion image model renders flowcharts / UML / schematics as garbage
// (fake symbols, scrambled labels); the useful answer is text — Mermaid /
// PlantUML / ASCII / structured description / code. So a diagram noun is a
// non-pixel artefact: it vetoes the image-gen rules even when a rendering
// verb ("draw"/"create") is present, as for TEXT_ART. A settled policy call.
const DIAGRAM_NOUN =
  /\b(?:flow[\s-]?chart|state[\s-]+(?:diagram|machine|chart)|sequence[\s-]+diagram|activity[\s-]+diagram|class[\s-]+diagram|component[\s-]+diagram|use[\s-]?case[\s-]+diagram|uml(?:[\s-]+diagram)?|er[\s-]+diagram|entity[\s-]+relationship(?:[\s-]+diagram)?|circuit[\s-]+diagram|wiring[\s-]+(?:diagram|schematic)|schematic|block[\s-]+diagram|data[\s-]?flow[\s-]+diagram|venn[\s-]+diagram|org(?:an(?:isation|ization))?(?:al)?[\s-]+chart|gantt[\s-]+chart|network[\s-]+diagram)\b/i
const CODE_CONTEXT =
  /\b(?:code|coding|script|scripts|program(?:ming|s)?|function|algorithm|html|css|javascript|typescript|python|java|sql|ahk|landing\s+page|web\s?site|web\s?page|front-?end|back-?end)\b/i

// Comma-led tag-style image prompts open with a bare visual-medium noun
// ("Sketch, black and white, spring, sunny day, …"). The object-gated rule 4
// below drops these because the medium word is both the leading token and the
// only image noun; this narrow rule recovers them (medium noun + immediate
// comma) without reopening the verb-anywhere surface.
const IMAGE_MEDIUM_TAG =
  /^\s*(?:sketch|drawing|painting|illustration|portrait|render(?:ing)?|photo(?:graph)?|concept\s+art)\s*,/i

// Standalone image-gen openings that don't need the noun pairing — the
// verb plus a stylistic phrase is unambiguous on its own. Excludes the
// legal/legalese idioms that share the same opening shape ("draw up a
// contract," "render an opinion," "render assistance"). The exclusion
// list came from a curated test set where `draw up` and `render an opinion`
// fired at 0.95.
const IMAGE_GEN_STANDALONE_LEGAL_IDIOM =
  /^\s*(?:please\s+)?(?:draw\s+(?:me\s+|us\s+)?(?:up|down|out)\b|render\s+(?:me\s+|us\s+)?(?:an?\s+(?:opinion|verdict|judg[e]?ment|decision|account|verdict)|assistance|aid|help|services|unto)\b)/i
const IMAGE_GEN_STANDALONE =
  /^\s*(?:please\s+)?(draw|illustrate|paint|sketch|render)\s+(me\s+)?(a|an|the|some|this|that)\b/i
// Verbal art-imperatives with a direct objective ("draw me X" / "paint
// us X") where X is any noun phrase — no article required. The "me|us"
// objective construction is a tight image-gen idiom; the article-less
// shape catches proper-noun / abstract-concept objects ("draw me Plato's
// allegory of the cave", "sketch us Einstein") that IMAGE_GEN_STANDALONE
// misses. Verb list omits `render` (idiom collisions: "render me unto
// Caesar", "render us assistance") and `make` (open-domain breadth:
// "make me a list"). `up|down|out` after the pronoun is suppressed by
// IMAGE_GEN_STANDALONE_LEGAL_IDIOM above.
const IMAGE_GEN_STANDALONE_OBJECTIVE =
  /^\s*(?:please\s+)?(draw|illustrate|paint|sketch)\s+(?:me|us)\s+\S+/i
// Visual-call-to-mind verbs that often carry a figurative sense ("Picture
// this:", "Imagine that you're …"). Article slot tightened to `a|an|the|some`
// — drops `this|that` — so the figurative imperatives defer to the embedding
// layer while concrete "Picture a happy family of penguins …" still
// short-circuits to image-gen.
//
// `imagine` was dropped: it is overwhelmingly figurative ("Imagine a world
// where…", "Imagine a fictional dictatorship…") and was firing at 0.95 on
// premise-setting prose. `picture`/`visualize` are retained — the synthetic
// natural-image set leads with "picture a …", so removing it would cost genuine
// recall.
const IMAGE_GEN_STANDALONE_VISUAL =
  /^\s*(?:please\s+)?(picture|visualize|visualise)\s+(me\s+)?(an?|the|some)\b/i

// The image noun must be the verb's *object* (verb → optional me/us →
// optional article → ≤3 modifier words → image noun), not merely present
// somewhere in a long prompt. This is what stops "make the voice overs … each
// scene:", "create a description … of digital art", and "show me a happier
// prompt … wallpaper" from firing on a deep, non-object image noun while
// keeping "Generate a photorealistic image of …", "Make a vintage poster …",
// and "Render an isometric illustration of …" matching.
//
// The modal and `please` widenings still REQUIRE an image noun in the object
// slot, so verb-only and non-image-noun false positives stay closed.
const IMAGE_GEN_VERB_OBJECT =
  /^\s*(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|will\s+you\s+|would\s+you\s+(?:be\s+able\s+to\s+)?|i\s+want\s+(?:you\s+to\s+)?|i'?d?\s+like\s+(?:you\s+to\s+)?)?(?:please\s+)?(?:draw|generate|create|make|render|paint|sketch|illustrate|design|produce|show|whip\s+up)(?:\s+(?:me|us))?\s+(?:a|an|the|some|this|that)?\s*(?:[\w-]+\s+){0,3}(?:image|picture|pic|photo|photograph|art(?:work)?|illustration|drawing|painting|render(?:ing)?|sketch|portrait|logo|poster|wallpaper|icon|scene|concept\s+art|album\s+cover)\b/i

// Subject + want-verb + (article) + image-noun + connective — catches the
// noun-following request shape "I'd like an image of …", "I want a picture
// of …", "I'm looking for a portrait of …" plus the parallel imperative
// shape "Give me an image of …", "Show me a picture of …", "Send me a
// portrait of …" that the verb-only IMAGE_GEN_VERB_OBJECT misses. Connective
// is required so "Give me an image, please." (no subject content) defers,
// and the article + image-noun + connective ordering protects the meta-
// prompt subspace ("Give me a prompt template for generating images of
// pets." defers because `prompt template` sits in the noun slot, not an
// image-noun).
//
// Up to three modifiers may precede the noun ("an oil painting of …"); the
// required connective still bounds false positives.
const IMAGE_REQUEST_NOUN =
  /^\s*(?:please\s+)?(?:(?:i|we)(?:(?:'?d|\s+would)?\s+(?:like|want|need|love)|'?m\s+looking\s+for)|(?:give|show|send)\s+(?:me|us))\s+(?:an?|the|some)\s+(?:[\w-]+\s+){0,3}(?:image|picture|pic|photo|photograph|art(?:work)?|illustration|drawing|painting|render(?:ing)?|sketch|portrait|logo|poster|wallpaper|scene)\s+(?:of|showing|depicting|featuring|with)\b/i

// Article-led image request with no verb/subject prefix — "an image of a
// cute corgi", "a watercolour painting of a quiet harbour at dawn". Mirrors
// IMAGE_REQUEST_NOUN's tail (article → ≤3 medium-modifier words → image-noun
// → connective) but drops its subject/verb opener, which is exactly why the
// imperative (rule 4/5) and subject-led (rule 6) rules all miss it, and the
// embedding layer routes only within text (eligibility.ts). Singular image-nouns only: the `\b`-bounded alternation won't
// match plural "images"/"pictures", which keeps "a collection of pictures
// of …" out. The required connective bounds the FP surface.
const IMAGE_NOUN_LEADING =
  /^\s*(?:a|an|the|some)\s+(?:[\w-]+\s+){0,3}(?:image|picture|pic|photo|photograph|art(?:work)?|illustration|drawing|painting|render(?:ing)?|sketch|portrait|logo|poster|wallpaper|scene)\s+(?:of|showing|depicting|featuring|with)\b/i

// Figurative-idiom guard for the article-led shape — "a picture of health",
// "the picture of innocence", "an image of God/professionalism". These fit
// IMAGE_NOUN_LEADING exactly (article + picture/image + of + abstract noun);
// the connective requirement does NOT exclude them, so guard explicitly.
const IMAGE_NOUN_LEADING_IDIOM =
  /^\s*(?:a|an|the)\s+(?:picture|image|portrait|vision)\s+of\s+(?:health|innocence|god|professionalism|success|despair|misery|grace|virtue|perfection|beauty|youth|calm|serenity|contentment|elegance|sophistication|defiance|composure|confidence)\b/i

// Edit-style phrases applied to "the picture / this image / it" —
// strongly signal image-generation-edit even without an attached image,
// though attached-image presence is the primary signal we check first.
const IMAGE_EDIT_PHRASING =
  /\b(remove|erase|delete|change|swap|replace|edit|crop|recolour|recolor|retouch|adjust|add|make)\b.*\b(background|foreground|sky|colou?r|shirt|hair|hat|text|watermark|lighting|the\s+(?:image|picture|photo)|this\s+(?:image|picture|photo))\b/i

// Edit-imperative verbs at the start of the prompt — broader than
// IMAGE_EDIT_PHRASING's verb list because the rules below pair it with a
// separate gating signal (rule 1: hasAttachedImage; rule 3:
// hasRecentGeneratedImage + a referential pronoun) in place of an image-
// context noun. Includes placement verbs (put / place / attach) that the
// existing rule 2 list omits because they're ambiguous in text-only
// contexts. Politeness/modal prefix mirrors IMAGE_GEN_VERB_OBJECT; the
// leading discourse-marker prefix (`no`, `nope`, `wait`, `actually`,
// `ok`/`okay`, `hmm`) lets chat-correction shapes like "no make it look
// like a stick figure tho" reach the verb match. Shared between rule 1
// (attached-image verb gate) and rule 3 (contextual edit on recent
// generated image); keep them in sync by editing this one place.
const EDIT_IMPERATIVE_VERB_PREFIX =
  /^\s*(?:(?:no|nope|wait|actually|hmm|ok|okay)[,!]?\s+)?(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|will\s+you\s+|i\s+want\s+(?:you\s+to\s+)?|i'?d?\s+like\s+(?:you\s+to\s+)?)?(put|place|attach|add|give|gift|dress|clothe|remove|erase|delete|change|swap|replace|edit|crop|recolour|recolor|retouch|adjust|make)\b/i

// Ditransitive "give X a/some <idiom>" — non-visual idioms that share the
// edit-verb + pronoun-referent shape now that `give` is an edit verb (above)
// and bare `it` / animate pronouns are referents (below). Excluded from rules
// 1 and 3 so "give it a rest" / "give him a call" right after an image
// generation does NOT route image-edit. The match is shape-specific, so it
// never suppresses a genuine edit ("give him a hat" has no idiom object).
const GIVE_IDIOM =
  /\bgive\s+(?:it|them|him|her|me|us)\s+(?:a\s+(?:rest|try|go|shot|whirl|break|chance|second|moment|minute|hand|call|ring|buzz|look|read|listen|spin)|some\s+(?:thought|space|time|room|love|credit|slack))\b/i

// Pronoun referent pointing back at a recently generated image —
// possessive `its` plus bare `it`, `this`, `that`, and the animate
// pronouns `him|her|them|he|she|they`. Once narrowed to `its` to avoid
// text-side phrasings like "put it on hold", "make this a list". The triple
// gate (hasRecentGeneratedImage + edit-imperative verb + this referent)
// bounds the FP surface: a bare-pronoun utterance needs a recent generated
// image AND an edit verb to mis-fire, which is rare.
// Broadened on second-instance evidence: the follow-up prompt `no make it
// look like a stick figure tho` after a Mona Lisa generation mis-routed to
// text-general because `\bits\b` didn't match bare `it`. Broadened again on
// third-instance evidence: animate-subject edits ("give him a hat", "dress
// her in a coat") referred to the generated subject with `him|her|them`,
// which the inanimate-only set missed. Adding `give` as an edit verb
// reopens ditransitive idioms ("give it a rest"); GIVE_IDIOM (above) is the
// companion guard that keeps those out of rules 1 and 3.
const IMAGE_EDIT_CONTEXTUAL_REFERENT = /\b(it|its|this|that|him|her|them|he|she|they)\b/i

// ---------------------------------------------------------------------------
// Rule 3b — imperative edit-continuation on a recently generated image.
//
// Rules 2/3 catch edits via a verb *whitelist* (an enumerated set of edit
// verbs) paired with an image noun (rule 2) or a referent pronoun (rule 3).
// That surface has been widened three times and keeps missing real shapes —
// e.g. "open up the shirt and add a neck jewelry" opens with a verb that is
// not on the whitelist and carries no referent pronoun, so both rules defer
// and the turn falls to a text model. So this rule uses a *different
// mechanism* rather than more regex: it keys on imperative MOOD +
// reference-to-existing-scene, which is open-vocabulary (any leading verb),
// and is gated on hasRecentGeneratedImage so it only fires post-generation.
//
// Guards run in both false-positive directions, both measured by the offline
// harness: text→edit (FP1, the load-bearing text→image=0 invariant) and
// new→edit (FP2, a fresh whole-subject request is a NEW image, not an edit).

// Leading discourse markers + politeness/modal prefix, stripped before the
// clause head is inspected. Mirrors EDIT_IMPERATIVE_VERB_PREFIX's prefix but
// is a standalone consumer (no verb captured) so the *remainder's* head token
// can be tested for imperative mood.
const CONTINUATION_LEAD =
  /^\s*(?:(?:no|nope|nah|wait|actually|hmm|ok|okay|yeah|yep|yes|hey|so|and|also|then|now)[,!.]*\s+)*(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|would\s+you\s+|will\s+you\s+|i\s+want\s+(?:you\s+to\s+)?|i'?d?\s+like\s+(?:you\s+to\s+)?|let'?s\s+|lets\s+)?(?:please\s+|just\s+|now\s+|then\s+)?/i

// Statement / question openers that are NOT imperative mood. If the clause
// head (after CONTINUATION_LEAD) matches, the turn is a statement or a
// question — not an edit command — so rule 3b defers. Covers articles /
// possessives / demonstratives, subject pronouns, wh-words, and copula / aux
// question openers. This is the structural signal that keeps compliments and
// observations ("the shirt looks great") and questions out of the edit route.
const NON_IMPERATIVE_HEAD =
  /^(?:the|a|an|this|that|these|those|my|your|his|her|its|our|their|i|you|he|she|it|we|they|there|here|what|who|whom|whose|where|when|why|which|how|is|are|was|were|do|does|did|can|could|will|would|shall|should|may|might|must|have|has|had|am)\b/i

// FP direction 1 — text/conversational speech acts that must never become an
// edit even with a scene reference. Wh-questions are already caught by
// NON_IMPERATIVE_HEAD + the trailing-"?" guard; this catches text-task verbs
// anywhere. Deliberately omits image-colliding words (caption/title/transcribe)
// — the safe bias is to defer those, never to invent a text→image FP.
const CONTINUATION_TEXT_TASK =
  /\b(?:summari[sz]e|translate|explain|describe|write|list|define|rewrite|paraphrase|proofread|analy[sz]e|compare|calculate|solve|count|spell|pronounce|answer|tell|say|rate|review|suggest|recommend|thanks?|thank\s+you)\b/i

// Reference-to-existing-scene — the FP-direction-2 gate; at least one required.
// A definite NP names an element already in the generated image ("the shirt",
// "the background"); an additive verb augments the scene ("add a hat"); a
// referent pronoun points back at it (IMAGE_EDIT_CONTEXTUAL_REFERENT, reused).
const SCENE_DEFINITE_NP = /\bthe\s+[a-z][a-z'-]*/i
const SCENE_ADDITIVE = /\b(?:add|attach|insert|overlay)\s+(?:a|an|some|the|more|another)\b/i

// FP direction 2 exclusion — a fresh indefinite whole subject is a NEW image,
// not an edit. Creation verb + indefinite article at the clause head ("make a
// castle", "draw a dog", "generate an owl") → defer so it falls through to the
// image-new rules. Additive shapes ("add a hat") are excluded from this list,
// so they still route edit.
const FRESH_WHOLE_SUBJECT =
  /^(?:draw|make|create|generate|paint|render|sketch|produce|build|design|show\s+me|give\s+me)\s+(?:an?|another|some)\b/i

// Code fences and explicit code-language markers in the prompt body —
// when present, the user is almost always asking about code, regardless
// of the surrounding prose.
const CODE_FENCE =
  /```|^(?:[ \t]*)(?:function|class|def|import|const|let|var|public\s+(?:class|static)|fn\s+\w+\()/m

export const heuristicRouter: HeuristicLayer = {
  classify(prompt, context): RouteDecision | null {
    const text = prompt.trim()
    if (!text) return null

    // 1. Attached-image present + an edit-imperative verb at the start of
    //    the prompt → image-generation-edit. The verb gate (added on
    //    second-instance evidence: vision-Q&A prompts like "when was this
    //    created?" + attached painting were misrouting to image-edit)
    //    keeps explicit edits on the heuristic path while letting Q&A
    //    about the attachment defer to the embedding layer (which can
    //    route to text-general where a vision-capable text model
    //    answers). Reuses EDIT_IMPERATIVE_VERB_PREFIX with rule 3 — the
    //    same verb alternation + discourse-marker / `please` prefix
    //    construct.
    if (
      context.hasAttachedImage &&
      EDIT_IMPERATIVE_VERB_PREFIX.test(text) &&
      !GIVE_IDIOM.test(text)
    ) {
      return {
        route: 'image-generation-edit',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'attached-image',
      }
    }

    // 2. Edit-style phrasing referencing an existing image — fires
    //    even without an attached image, since the conversation may
    //    have a recent generated image.
    if (
      IMAGE_EDIT_PHRASING.test(text) &&
      (context.hasRecentGeneratedImage ||
        /\b(the\s+(?:image|picture|photo|portrait|painting|drawing|illustration|photograph)|this\s+(?:image|picture|photo|portrait|painting|drawing|illustration|photograph)|it)\b/i.test(
          text,
        ))
    ) {
      return {
        route: 'image-generation-edit',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'image-edit-phrasing',
      }
    }

    // 3. Recent-generated-image conversation state + imperative edit verb
    //    + pronoun referent (it / its / this / that) → image-generation-
    //    edit. Catches edits where the prompt lacks an image-context noun
    //    ("Put a laser on its back…", "make it look like a stick figure")
    //    because the conversation has a generated image to edit against.
    //    Gated on conversation state so it only fires post-generation; the
    //    broader-verb + bare-pronoun scope is bounded by the triple gate.
    //    Sits after rule 2 so explicit-image-noun phrasings still match
    //    the more specific 'image-edit-phrasing'.
    if (
      context.hasRecentGeneratedImage &&
      EDIT_IMPERATIVE_VERB_PREFIX.test(text) &&
      IMAGE_EDIT_CONTEXTUAL_REFERENT.test(text) &&
      !GIVE_IDIOM.test(text)
    ) {
      return {
        route: 'image-generation-edit',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'image-edit-contextual',
      }
    }

    // Legal/legalese idiom guard. The image-noun list necessarily
    // includes the same verb stems used by the rule-4 verb alternation
    // ("draw" matches "drawing," "render" matches "rendering"), so a prompt
    // opening with "Draw up a contract" or "Render an opinion" would
    // otherwise satisfy rule 4 before rule 5 could veto it. Gate both rules
    // 4 and 5 on this check.
    const isLegalIdiom = IMAGE_GEN_STANDALONE_LEGAL_IDIOM.test(text)

    // Text-art / diagram / code-context suppression. ASCII/text-art objects,
    // structured technical diagrams, and coding prompts all use image
    // verbs/nouns without requesting a pixel image, so they veto the image-gen
    // rules 4/5/6 below and fall through to the text cluster. Rule 7
    // (code-fence → text-code) still runs, so a genuine code prompt that this
    // suppresses lands on the right route, not nowhere.
    const suppressImageGen =
      TEXT_ART.test(text) || DIAGRAM_NOUN.test(text) || CODE_CONTEXT.test(text)

    // 3b. Imperative edit-continuation on a recently generated image. Fires
    //     when the turn is an imperative command (leading base-form verb, no
    //     statement/question opener) that references the existing scene (a
    //     definite NP, an additive verb, or a referent pronoun) — the shape
    //     rules 2/3 miss because the leading verb is off their whitelist and
    //     there is no referent pronoun ("open up the shirt and add a neck
    //     jewelry"). Open-vocabulary by design; gated on hasRecentGeneratedImage
    //     so it only fires post-generation. Sits after rules 2/3 (they keep
    //     their specific labels) and before the image-new rules (a genuine edit
    //     resolves to edit, not new). Two false-positive guards, both measured
    //     by the offline harness: the text-task/question exclusion (FP1, the
    //     text→image=0 invariant) and the fresh-whole-subject exclusion (FP2, a
    //     new-image request must not be swallowed). GIVE_IDIOM keeps the newly
    //     reachable "give it a rest" idiom out; suppressImageGen / isLegalIdiom
    //     keep diagram/code/text-art and legalese contexts out.
    if (context.hasRecentGeneratedImage && !suppressImageGen && !isLegalIdiom) {
      const head = text.replace(CONTINUATION_LEAD, '')
      if (
        !CONTINUATION_TEXT_TASK.test(text) &&
        !/\?\s*$/.test(text) &&
        !NON_IMPERATIVE_HEAD.test(head) &&
        !FRESH_WHOLE_SUBJECT.test(head) &&
        (SCENE_DEFINITE_NP.test(text) ||
          SCENE_ADDITIVE.test(text) ||
          IMAGE_EDIT_CONTEXTUAL_REFERENT.test(text)) &&
        !GIVE_IDIOM.test(text)
      ) {
        return {
          route: 'image-generation-edit',
          confidence: HEURISTIC_CONFIDENCE,
          path: 'heuristic',
          matched: 'image-edit-imperative-continuation',
        }
      }
    }

    // 4. Imperative image-generation phrasing with the image noun as the
    //    verb's *object* → image-generation-new. Object-gated (not "noun
    //    anywhere") so a deep, non-object image noun in a long text prompt no
    //    longer fires. The comma-led tag form ("Sketch, black and white, …")
    //    is recovered by IMAGE_MEDIUM_TAG. The verb-only case still defers —
    //    "generate a function that…" / "make me a list" carry no image noun.
    if (
      !isLegalIdiom &&
      !suppressImageGen &&
      (IMAGE_GEN_VERB_OBJECT.test(text) || IMAGE_MEDIUM_TAG.test(text))
    ) {
      return {
        route: 'image-generation-new',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'image-gen-imperative+noun',
      }
    }

    // 5. "Draw / paint / sketch / render / illustrate me a/an/the …"
    //    is a tight idiom for image generation. No noun required.
    //    Visual-call-to-mind verbs (picture/imagine/visualize) share the
    //    shape but use a tighter article slot to avoid figurative usage.
    if (
      !isLegalIdiom &&
      !suppressImageGen &&
      (IMAGE_GEN_STANDALONE.test(text) ||
        IMAGE_GEN_STANDALONE_OBJECTIVE.test(text) ||
        IMAGE_GEN_STANDALONE_VISUAL.test(text))
    ) {
      return {
        route: 'image-generation-new',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'image-gen-standalone',
      }
    }

    // 6. "I'd like / want / need an image of …" — noun-following request
    //    shape. Gated on legal-idiom for symmetry with rules 4 and 5 even
    //    though no current idiom opens with "I'd like a/an/the".
    if (!isLegalIdiom && !suppressImageGen && IMAGE_REQUEST_NOUN.test(text)) {
      return {
        route: 'image-generation-new',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'image-request-noun',
      }
    }

    // 6b. Article-led image request — "an image of a cute corgi", "a
    //     watercolour painting of …". No verb/subject opener, so rules 4/5/6
    //     all miss it, and the embedding layer no longer catches it. Bounded
    //     by the required connective, the same legal-idiom / suppress gates as
    //     rules 4–6, and a figurative-idiom guard ("a picture of health").
    //     Only the explicit image-noun opening is in scope — bare-subject
    //     shapes ("make a balloon") still defer.
    if (
      !isLegalIdiom &&
      !suppressImageGen &&
      !IMAGE_NOUN_LEADING_IDIOM.test(text) &&
      IMAGE_NOUN_LEADING.test(text)
    ) {
      return {
        route: 'image-generation-new',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'image-noun-leading',
      }
    }

    // 7. Code fences or language keywords at the start of a line → code.
    if (CODE_FENCE.test(text)) {
      return {
        route: 'text-code',
        confidence: HEURISTIC_CONFIDENCE,
        path: 'heuristic',
        matched: 'code-fence-or-keyword',
      }
    }

    return null
  },
}
