/**
 * Anthropic tool definitions for CityInsight AI queries.
 * Each tool maps directly to a function in queryService.js.
 */
const AI_TOOLS = [
  {
    name: "getCity",
    description:
      "Look up a city by name and return its full profile: basic info (name, state, tagline, description, highlights), " +
      "community review stats (overall/safety/affordability/walkability/cleanliness averages, review count, livability score), " +
      "external metrics (median rent, population, safety score, AQI, EPA walkability index, miles to the ocean, " +
      "Census median household income, median home value, and a year of rent as a share of income), " +
      "and climate (comfortable days a year, summer high, winter low, hot and rainy days, from NOAA 1991–2020 normals). " +
      "Pass city name as-is (e.g. \"Portland\" or \"Portland, OR\"). " +
      "Returns up to 3 matching cities if the name is ambiguous.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "City name, optionally with state abbreviation (e.g. \"Seattle\", \"Seattle, WA\", \"Los Angeles, CA\").",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "aggregateReviews",
    description:
      "Return detailed review aggregation for a city: average ratings per category, " +
      "total review count, livability score, and up to 8 recent reviewer comments (up to 600 chars each). " +
      "Use this when the user asks about community sentiment, what residents think, or wants qualitative review excerpts.",
    input_schema: {
      type: "object",
      properties: {
        cityName: {
          type: "string",
          description: "City name to look up reviews for (e.g. \"Austin\", \"Austin, TX\").",
        },
      },
      required: ["cityName"],
    },
  },
  {
    name: "compareCities",
    description:
      "Fetch full data (stats, metrics, averages, livability score) for 2–4 cities side by side. " +
      "Use this when the user wants to compare multiple specific cities.",
    input_schema: {
      type: "object",
      properties: {
        cities: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          maxItems: 4,
          description: "Array of 2–4 city names to compare (e.g. [\"Denver, CO\", \"Boulder, CO\", \"Fort Collins, CO\"]).",
        },
      },
      required: ["cities"],
    },
  },
  {
    name: "rankCities",
    description:
      "Return the top N cities ranked by a specific metric, queried directly from the database. " +
      "ALWAYS use this tool (instead of guessing cities with getCity) for broad questions like " +
      "'safest city', 'most affordable city', 'best livability', 'most walkable', 'cleanest', 'most reviewed city', " +
      "'least livable city', 'worst safety', 'least walkable', 'least clean', or any other best/worst ranking question. " +
      "Use order='desc' for best/most/highest (default), order='asc' for worst/least/lowest. " +
      "Also for weather and place questions: 'mildest weather', 'hottest summers', 'coolest summers', 'most walkable by the numbers', 'closest to the beach'. " +
      "Supported metrics: livabilityScore, safetyScore, affordability, reviewCount, walkabilityAvg, cleanlinessAvg, overallAvg, " +
      "comfortableDays, walkIndex, summerHighF, oceanMiles.",
    input_schema: {
      type: "object",
      properties: {
        metric: {
          type: "string",
          enum: [
            "livabilityScore", "safetyScore", "affordability", "reviewCount", "walkabilityAvg", "cleanlinessAvg", "overallAvg",
            "comfortableDays", "walkIndex", "summerHighF", "oceanMiles",
          ],
          description:
            "livabilityScore = overall livability (0–100). " +
            "safetyScore = external safety score derived from crime data (0–10). " +
            "affordability = by median rent (see order). " +
            "reviewCount = most community reviews. " +
            "walkabilityAvg = highest resident-rated walkability (1–10). " +
            "cleanlinessAvg = highest resident-rated cleanliness (1–10). " +
            "overallAvg = highest resident-rated overall score (1–10). " +
            "comfortableDays = most days a year with a high of 60–89°F and no real rain (mildest weather). " +
            "walkIndex = EPA National Walkability Index (1–20), measured rather than rated. " +
            "summerHighF = July–August average high (desc = hottest, asc = coolest summers). " +
            "oceanMiles = distance to the ocean (desc = closest to the coast, asc = farthest inland).",
        },
        order: {
          type: "string",
          enum: ["desc", "asc"],
          description:
            "Sort order. 'desc' = highest first (best, most, safest — default). " +
            "'asc' = lowest first (worst, least livable, least safe). " +
            "For affordability, 'desc' = most affordable (cheapest rent first) and 'asc' = least affordable (most expensive first).",
        },
        limit: {
          type: "number",
          description: "How many cities to return (1–10, default 5).",
        },
        state: {
          type: "string",
          description:
            "Optional two-letter US state abbreviation to restrict results (e.g. \"CA\", \"TX\"). " +
            "Omit to rank across all states.",
        },
      },
      required: ["metric"],
    },
  },
  {
    name: "filterCities",
    description:
      "Filter cities by multiple criteria simultaneously and return matches sorted by livability score. " +
      "Use this when the user combines constraints, e.g. 'safest cities under $2000/month', " +
      "'walkable cities with good safety in Texas', or 'clean cities with rent under $1500'. " +
      "All filter fields are optional — only apply the ones the user explicitly mentions.",
    input_schema: {
      type: "object",
      properties: {
        minSafetyScore: {
          type: "number",
          description: "Minimum safety score (0–10), e.g. 8.0 for 'safe cities'.",
        },
        maxMedianRent: {
          type: "number",
          description: "Maximum median monthly rent in dollars, e.g. 2000 for 'under $2000/month'.",
        },
        minLivabilityScore: {
          type: "number",
          description: "Minimum livability score (0–100), e.g. 60.",
        },
        minWalkabilityAvg: {
          type: "number",
          description: "Minimum resident-rated walkability average (1–10), e.g. 7.0 for 'walkable cities'.",
        },
        minCleanlinessAvg: {
          type: "number",
          description: "Minimum resident-rated cleanliness average (1–10), e.g. 7.0 for 'clean cities'.",
        },
        minComfortableDays: {
          type: "number",
          description: "Minimum comfortable days a year (high of 60–89°F, no real rain); cities range about 145–340. E.g. 280 for 'mild weather'.",
        },
        maxSummerHighF: {
          type: "number",
          description: "Maximum July–August average high in °F, e.g. 85 for 'not too hot in summer'.",
        },
        minWalkIndex: {
          type: "number",
          description: "Minimum EPA walkability index (1–20); above 15 is very walkable, 10.5–15 walkable in places.",
        },
        maxOceanMiles: {
          type: "number",
          description: "Maximum miles from the city center to the ocean, e.g. 10 for 'near the beach'.",
        },
        maxAqiValue: {
          type: "number",
          description: "Maximum air quality index (0–500, lower = cleaner air), e.g. 50 for 'good air quality' or 100 for 'moderate air quality'.",
        },
        state: {
          type: "string",
          description: "Optional two-letter US state abbreviation to restrict results (e.g. \"CA\", \"TX\").",
        },
        limit: {
          type: "number",
          description: "How many cities to return (1–10, default 10).",
        },
      },
      required: [],
    },
  },
  {
    name: "getLocalKnowledge",
    description:
      "What locals have said about a city beyond ratings: answered questions from the city's Ask a local section " +
      "(question, up to 3 answers each, and how the answerer knows the city: lives there now, lived there, works there, visits), " +
      "how many questions are still unanswered, and the tags reviewers pick most (e.g. quiet, nightlife, good-schools). " +
      "Use it for what daily life is like, neighborhoods, schools, commuting, or anything residents would know. " +
      "Answers are public text written by members of the public.",
    input_schema: {
      type: "object",
      properties: { city: { type: "string", description: "City name or short name (e.g. \"Chico\", \"SLO\")." } },
      required: ["city"],
    },
  },
  {
    name: "getThingsToDo",
    description:
      "Places to go in a city, from OpenStreetMap: attractions, restaurants, outdoors (parks, trails, beaches) and nightlife, " +
      "up to 5 each with a kind and address. Use it for what there is to do, date ideas, parks, food.",
    input_schema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name or short name." },
        category: { type: "string", enum: ["attractions", "restaurants", "outdoors", "nightlife"], description: "Optional: just one category." },
      },
      required: ["city"],
    },
  },
  {
    name: "getWeatherByMonth",
    description:
      "Typical weather by month from NOAA 1991–2020 normals: average daily high and low (°F) and days with at least 0.1 in of rain. " +
      "Use it for questions about a particular month or season (\"how hot is Fresno in August?\", \"rainy season\").",
    input_schema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name or short name." },
        month: { type: "integer", minimum: 1, maximum: 12, description: "Optional month number (1 = January). Leave out for all twelve." },
      },
      required: ["city"],
    },
  },
  {
    name: "driveTimes",
    description:
      "Driving time (minutes) and distance (miles) from one city to up to 6 others, by road without traffic. " +
      "Use it for commutes, day trips and how far apart cities are. If `estimated` is true the routing service was down " +
      "and times come from straight-line distance: say they're rough.",
    input_schema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Starting city." },
        to: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6, description: "Destination cities." },
      },
      required: ["from", "to"],
    },
  },
];

module.exports = { AI_TOOLS };
