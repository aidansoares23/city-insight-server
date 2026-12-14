/**
 * Screens text that other people will read (reviews, display names) for slurs,
 * sexual content and insults. Built on the `obscenity` English list, which already
 * catches look-alike spellings ("n1gg3r", "fuuuck") and skips most innocent words
 * that contain a bad one ("Scunthorpe", "Middlesex", "analysis").
 *
 * Policy: everyday swearing is fine in a review ("the traffic is fucking awful"),
 * so EXPLETIVES are left out of the review list. Display names sit next to every
 * post a person writes, so they get the strict list. Name-calling without a listed
 * word ("what a moron") is left to reports and admin removal; no list catches it.
 *
 * Words are checked against city and county names in src/scripts/data and against
 * place names in test/lib.textFilter.test.js; add an exception here when a real
 * place trips it.
 */
const {
  DataSet,
  RegExpMatcher,
  englishDataset,
  englishRecommendedTransformers,
  pattern,
} = require("obscenity");

// Swearing aimed at things, not people. Allowed in reviews, not in display names.
const EXPLETIVES = new Set(["ass", "arse", "bollocks", "piss", "shit", "fuck", "turd"]);

// Too common in real names to block: Dickinson ND, Fort Dick CA, Hooker Oak in Chico.
const DROPPED = new Set(["dick", "hooker"]);

// Slurs the base list misses. `|x|` matches the whole word only, so "raccoon",
// "tycoon" and "spice" stay fine.
const EXTRA_SLURS = [
  ["spic", [pattern`|spic|`, pattern`|spics|`]],
  ["wetback", [pattern`wetback`]],
  ["beaner", [pattern`|beaner|`, pattern`|beaners|`]],
  ["gook", [pattern`|gook|`, pattern`|gooks|`]],
  ["coon", [pattern`|coon|`, pattern`|coons|`]],
  ["jap", [pattern`|jap|`, pattern`|japs|`]],
];

// Real places, names and words the list would otherwise flag (Cumming GA, Cummings).
const PLACE_EXCEPTIONS = ["rio negro", "penistone", "rapelje", "retardant", "cumming"];

function buildMatcher({ allowExpletives }) {
  const data = new DataSet()
    .addAll(englishDataset)
    .removePhrasesIf((p) => {
      const word = p.metadata?.originalWord;
      return DROPPED.has(word) || (allowExpletives && EXPLETIVES.has(word));
    });

  for (const [word, patterns] of EXTRA_SLURS) {
    data.addPhrase((phrase) => {
      phrase.setMetadata({ originalWord: word });
      for (const p of patterns) phrase.addPattern(p);
      return phrase;
    });
  }
  data.addPhrase((phrase) => {
    phrase.setMetadata({ originalWord: "(exceptions)" });
    for (const w of PLACE_EXCEPTIONS) phrase.addWhitelistedTerm(w);
    return phrase;
  });

  return new RegExpMatcher({ ...data.build(), ...englishRecommendedTransformers });
}

const reviewMatcher = buildMatcher({ allowExpletives: true });
const nameMatcher = buildMatcher({ allowExpletives: false });

/** True when text someone wrote for others to read contains a slur, sexual term or insult. */
function hasBlockedWords(text) {
  return typeof text === "string" && reviewMatcher.hasMatch(text);
}

/** Stricter check for display names: also blocks everyday swearing. */
function hasBlockedWordsInName(text) {
  return typeof text === "string" && nameMatcher.hasMatch(text);
}

const BLOCKED_TEXT_MESSAGE =
  "Please rephrase: that includes a word we don't allow (slurs, sexual terms or insults).";

module.exports = { hasBlockedWords, hasBlockedWordsInName, BLOCKED_TEXT_MESSAGE };
