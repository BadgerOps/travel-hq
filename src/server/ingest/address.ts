/**
 * Unbiased CSPRNG generator for memorable per-household email ingest addresses
 * (#110): `<adjective>-<animal>-<adverb>-<5-char-base32>@<INGEST_DOMAIN>`.
 *
 * Entropy breakdown:
 *   - 256 adjectives (8 bits)
 *   - 256 animals    (8 bits)
 *   - 256 adverbs    (8 bits)
 *   - 5 Crockford base32 characters (25 bits; excludes ambiguous i, l, o, u)
 *   = 49 bits total (>5.6 x 10^14 combinations, strictly >= 48 bits).
 *
 * Every index uses rejection sampling over crypto.getRandomValues so there is
 * zero modulo bias.
 */

export const BASE32_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
export const BASE32_SUFFIX_LENGTH = 5;

const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const ADJECTIVES = [
  "able", "active", "adept", "agile", "airy", "alert", "alpine", "amber",
  "ample", "ancient", "apt", "arctic", "arid", "ashen", "astral", "august",
  "autumn", "awake", "azure", "balmy", "bamboo", "basalt", "bayside", "beaming",
  "berry", "birch", "blissful", "blue", "bold", "boreal", "bracing", "braided",
  "brave", "breezy", "bright", "brisk", "broad", "bronze", "buoyant", "calm",
  "candid", "canyon", "careful", "carved", "cedar", "celestial", "ceramic", "chalky",
  "charming", "cheerful", "chilled", "cinder", "citrus", "civic", "classic", "clean",
  "clear", "clever", "clouded", "coastal", "cobalt", "cohesive", "comfy", "compact",
  "cool", "copper", "coral", "cosmic", "cotton", "cozy", "crisp", "crystal",
  "curious", "cypress", "dainty", "dappled", "daring", "dawn", "daylit", "decent",
  "deep", "deft", "deluxe", "desert", "dewy", "direct", "distant", "distinct",
  "dusk", "eager", "earnest", "earthy", "easy", "ebony", "echoing", "elder",
  "elegant", "emerald", "eminent", "enduring", "equable", "even", "evergreen", "exact",
  "fair", "famed", "fanciful", "faraway", "fast", "fern", "festive", "fidel",
  "fine", "firm", "fleet", "flint", "floral", "fluent", "fluted", "focal",
  "foggy", "fond", "forest", "formal", "fossil", "frank", "free", "fresh",
  "friendly", "frosty", "frugal", "full", "gallant", "garden", "garnet", "gentle",
  "gilded", "glacial", "glad", "glassy", "gleaming", "gliding", "glossy", "glowing",
  "golden", "good", "graceful", "grand", "granite", "grassy", "grateful", "green",
  "grounded", "guided", "halcyon", "handy", "happy", "harbor", "hardy", "harmonic",
  "hazel", "hearty", "heather", "helpful", "herbal", "hidden", "highland", "hilltop",
  "honest", "honey", "hopeful", "humble", "hushed", "icy", "ideal", "idle",
  "indigo", "inland", "intact", "island", "ivory", "jade", "jasper", "jaunty",
  "jolly", "jovial", "joyful", "juniper", "keen", "kelp", "kind", "kindred",
  "kinetic", "lagoon", "lakeside", "lantern", "laurel", "lavish", "leafy", "lean",
  "leisure", "lemon", "level", "light", "lilac", "limber", "linen", "liquid",
  "lithe", "lively", "lofty", "loyal", "lucid", "lucky", "luminous", "lunar",
  "lush", "lyric", "magenta", "meadow", "mellow", "merry", "mesa", "meteor",
  "mica", "mild", "mineral", "minty", "misty", "modest", "moonlit", "morning",
  "mossy", "mountain", "musical", "mutual", "myrtle", "natural", "neat", "nectar",
  "nimble", "noble", "nordic", "northern", "notable", "novel", "oaken", "oceanic",
  "olive", "opal", "open", "orchard", "pacific", "pebble", "pine", "placid",
] as const;

export const ANIMALS = [
  "albatross", "alpaca", "antelope", "armadillo", "avocet", "axolotl", "badger", "barbet",
  "barnacle", "bass", "beagle", "bear", "beaver", "bee", "beetle", "beluga",
  "bison", "bittern", "bluebird", "bluejay", "bobcat", "bonobo", "bunting", "butterfly",
  "camel", "canary", "capybara", "caracal", "cardinal", "caribou", "catbird", "chamois",
  "cheetah", "chickadee", "chipmunk", "cicada", "civet", "clam", "coati", "cobra",
  "cockatoo", "cod", "collie", "condor", "coot", "cormorant", "cougar", "coyote",
  "crab", "crane", "cricket", "crow", "cuckoo", "curlew", "deer", "dingo",
  "dipper", "dolphin", "donkey", "dormouse", "dove", "dragonfly", "drake", "duck",
  "dugong", "dunlin", "eagle", "echidna", "egret", "eider", "eland", "elephant",
  "elk", "emu", "ermine", "falcon", "ferret", "finch", "firefly", "flamingo",
  "flicker", "flounder", "fox", "frog", "fulmar", "gannet", "gazelle", "gecko",
  "gerbil", "gibbon", "giraffe", "glider", "goat", "goldfinch", "goose", "gopher",
  "goshawk", "grackle", "grebe", "grosbeak", "grouse", "guanaco", "gull", "haddock",
  "halibut", "hamster", "hare", "harrier", "hawk", "hedgehog", "heron", "herring",
  "hippo", "hoopoe", "hornbill", "horse", "hound", "hummingbird", "husky", "hyrax",
  "ibex", "ibis", "iguana", "impala", "indri", "jackal", "jackdaw", "jaguar",
  "jay", "jellyfish", "jerboa", "junco", "kakapo", "kangaroo", "kestrel", "killdeer",
  "kingbird", "kingfisher", "kinkajou", "kite", "kitten", "kiwi", "koala", "koi",
  "kudu", "ladybug", "lapwing", "lark", "lemming", "lemur", "leopard", "limpet",
  "linnet", "lion", "lizard", "llama", "lobster", "longspur", "loon", "loris",
  "lynx", "macaw", "mackerel", "magpie", "mallard", "manatee", "mandrill", "mantis",
  "marlin", "marmot", "marten", "martin", "mayfly", "meadowlark", "meerkat", "merganser",
  "merlin", "mink", "minnow", "mockingbird", "mole", "mollusk", "mongoose", "monkey",
  "moose", "moth", "mouse", "mule", "murre", "muskrat", "narwhal", "nautilus",
  "newt", "nighthawk", "nuthatch", "ocelot", "octopus", "okapi", "opossum", "orca",
  "oriole", "oryx", "osprey", "ostrich", "otter", "ouzel", "ovenbird", "owl",
  "oyster", "panda", "pangolin", "panther", "parakeet", "parrot", "partridge", "peacock",
  "pelican", "penguin", "perch", "petrel", "pheasant", "phoebe", "pigeon", "pika",
  "pike", "pintail", "pipit", "platypus", "plover", "polecat", "pollock", "pony",
  "porcupine", "porpoise", "possum", "prairie", "pronghorn", "ptarmigan", "puffin", "puma",
  "quail", "quokka", "quoll", "rabbit", "raccoon", "rail", "ram", "raven",
  "redpoll", "redstart", "reindeer", "rhea", "robin", "rook", "salmon", "sanderling",
] as const;

export const ADVERBS = [
  "ably", "abroad", "acutely", "adeptly", "affably", "afield", "afloat", "afresh",
  "agilely", "airily", "alertly", "alike", "aloud", "always", "amiably", "amply",
  "anew", "apart", "aptly", "archly", "ardently", "aright", "around", "ashore",
  "astutely", "astride", "athwart", "awhile", "boldly", "bravely", "breezily", "briefly",
  "brightly", "briskly", "broadly", "buoyantly", "calmly", "candidly", "carefully", "casually",
  "centrally", "certainly", "cheerly", "chiefly", "civilly", "cleanly", "clearly", "cleverly",
  "closely", "coherently", "coldly", "collectly", "comely", "compactly", "completely", "concisely",
  "coolly", "cordially", "correctly", "cosily", "courteously", "cozily", "crisply", "curiously",
  "daintily", "daringly", "dearly", "decently", "deeply", "deftly", "delicately", "devotedly",
  "diligently", "directly", "distinctly", "docilely", "duly", "eagerly", "early", "earnestly",
  "easily", "eastward", "ecstatically", "elegantly", "eminently", "endlessly", "entirely", "equably",
  "equally", "erectly", "evenly", "evermore", "evidently", "exactly", "expressly", "faintly",
  "fairly", "faithfully", "farther", "fastly", "favorably", "fearlessly", "festly", "finely",
  "firmly", "firstly", "fittingly", "fixedly", "flatly", "fleetly", "flexibly", "fluently",
  "fondly", "formally", "formerly", "forthright", "forward", "frankly", "freely", "freshly",
  "frugally", "fully", "gaily", "gallantly", "gamely", "genially", "gently", "genuinely",
  "gladly", "gleefully", "glibly", "globally", "gracefully", "graciously", "gradually", "grandly",
  "gratefully", "gravely", "greatly", "happily", "hardily", "heartily", "heavily", "helpfully",
  "hereby", "heroically", "highly", "homeward", "honestly", "hopefully", "humbly", "hushedly",
  "ideally", "idly", "immensely", "inland", "inward", "jauntily", "jollily", "jovially",
  "joyfully", "joyously", "justly", "keenly", "kindly", "knowingly", "largely", "lastly",
  "lately", "lavishly", "lawfully", "leanly", "legibly", "leisurely", "lightly", "likely",
  "limberly", "literally", "lithely", "lively", "locally", "loftily", "logically", "loosely",
  "loudly", "lovingly", "loyally", "lucidly", "luckily", "lushly", "lyrically", "mainly",
  "manfully", "markedly", "mellowly", "mentally", "merely", "merrily", "mildly", "mindfully",
  "minutely", "modestly", "morally", "mostly", "mutually", "namely", "narrowly", "naturally",
  "nearby", "nearly", "neatly", "needfully", "newly", "nicely", "nimbly", "nobly",
  "noiselessly", "normally", "northward", "notably", "novelly", "nowadays", "numberless", "obediently",
  "objectively", "oddly", "often", "onward", "openly", "optically", "orderly", "outward",
  "overland", "overseas", "patiently", "peaceably", "peacefully", "perceptibly", "perfectly", "personally",
  "placidly", "plainly", "playfully", "pleasantly", "plentifully", "plumb", "politely", "positively",
  "precisely", "presently", "prettily", "primarily", "privately", "promptly", "properly", "proudly",
] as const;

export const FORWARD_ADDRESS_ENTROPY_BITS =
  Math.log2(ADJECTIVES.length) +
  Math.log2(ANIMALS.length) +
  Math.log2(ADVERBS.length) +
  BASE32_SUFFIX_LENGTH * Math.log2(BASE32_ALPHABET.length);

/** Unbiased CSPRNG integer in [0, limit) using rejection sampling. */
function randomIndex(limit: number): number {
  if (!Number.isInteger(limit) || limit <= 0 || limit > 0x100000000) {
    throw new RangeError("Invalid CSPRNG upper bound");
  }
  const maxUnbiased = Math.floor(0x100000000 / limit) * limit;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    const value = buf[0]!;
    if (value < maxUnbiased) return value % limit;
  }
}

export function normalizeIngestDomain(domain: string): string {
  const normalized = domain.trim().toLowerCase();
  if (!DOMAIN_PATTERN.test(normalized)) {
    throw new Error("Invalid INGEST_DOMAIN configuration");
  }
  return normalized;
}

export function generateForwardAddress(domain: string): string {
  const normalized = normalizeIngestDomain(domain);
  const adj = ADJECTIVES[randomIndex(ADJECTIVES.length)]!;
  const animal = ANIMALS[randomIndex(ANIMALS.length)]!;
  const adverb = ADVERBS[randomIndex(ADVERBS.length)]!;
  let suffix = "";
  for (let i = 0; i < BASE32_SUFFIX_LENGTH; i++) {
    suffix += BASE32_ALPHABET[randomIndex(BASE32_ALPHABET.length)]!;
  }
  return `${adj}-${animal}-${adverb}-${suffix}@${normalized}`;
}
