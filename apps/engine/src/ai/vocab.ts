/**
 * Zero-shot tag vocabulary (~120 labels) for CLIP frame tagging (Wave 3b).
 * Grouped by category (shots / settings / subjects / actions / objects). CLIP
 * compares each frame embedding against the text embedding of "a photo of
 * {label}" (or a shot-specific prompt) and keeps the top matches above a
 * similarity floor. The label strings themselves are what we store as tags.
 */

export interface TagLabel {
  /** The tag stored on the asset (short, human). */
  tag: string;
  /** The natural-language prompt fed to CLIP's text encoder. */
  prompt: string;
  category: "shot" | "setting" | "subject" | "action" | "object";
}

function L(
  tag: string,
  category: TagLabel["category"],
  prompt?: string,
): TagLabel {
  return { tag, category, prompt: prompt ?? `a photo of ${tag}` };
}

export const TAG_VOCAB: TagLabel[] = [
  // ------------------------------- shots -------------------------------
  L("close-up", "shot", "a close-up shot of a face"),
  L("extreme close-up", "shot", "an extreme close-up shot"),
  L("medium shot", "shot", "a medium shot of a person"),
  L("wide shot", "shot", "a wide establishing shot"),
  L("aerial shot", "shot", "an aerial drone shot from above"),
  L("overhead shot", "shot", "a top-down overhead shot"),
  L("selfie", "shot", "a selfie shot of a person"),
  L("talking head", "shot", "a person talking to the camera"),
  L("screen recording", "shot", "a screen recording of a computer screen"),
  L("point of view", "shot", "a first person point of view shot"),
  L("slow motion", "shot", "a slow motion action shot"),
  L("black and white", "shot", "a black and white photo"),
  L("silhouette", "shot", "a silhouette against bright light"),
  L("bokeh background", "shot", "a shot with a blurry bokeh background"),
  L("text on screen", "shot", "a frame with large text on screen"),
  L("split screen", "shot", "a split screen layout"),

  // ------------------------------ settings -----------------------------
  L("outdoors", "setting", "an outdoor scene"),
  L("indoors", "setting", "an indoor scene"),
  L("office", "setting"),
  L("home", "setting", "a home interior"),
  L("kitchen", "setting"),
  L("bedroom", "setting"),
  L("studio", "setting", "a photo studio"),
  L("city street", "setting", "a busy city street"),
  L("nature", "setting", "a natural landscape"),
  L("forest", "setting"),
  L("beach", "setting"),
  L("mountains", "setting"),
  L("sky", "setting", "an open sky"),
  L("water", "setting", "a body of water"),
  L("night", "setting", "a night time scene"),
  L("daytime", "setting", "a bright daytime scene"),
  L("sunset", "setting"),
  L("restaurant", "setting"),
  L("cafe", "setting", "a coffee shop"),
  L("stage", "setting", "a performance stage"),
  L("classroom", "setting"),
  L("gym", "setting", "a fitness gym"),
  L("car interior", "setting", "the interior of a car"),
  L("crowd", "setting", "a crowd of people"),
  L("event", "setting", "a live event or conference"),

  // ------------------------------ subjects -----------------------------
  L("person", "subject", "a person"),
  L("man", "subject", "a man"),
  L("woman", "subject", "a woman"),
  L("group of people", "subject"),
  L("child", "subject", "a child"),
  L("face", "subject", "a human face"),
  L("hands", "subject", "close-up of hands"),
  L("animal", "subject", "an animal"),
  L("dog", "subject"),
  L("cat", "subject"),
  L("food", "subject", "a plate of food"),
  L("product", "subject", "a product on display"),
  L("logo", "subject", "a brand logo"),
  L("chart", "subject", "a data chart or graph"),
  L("map", "subject", "a map"),
  L("document", "subject", "a text document"),
  L("code", "subject", "source code on a screen"),
  L("user interface", "subject", "a software user interface"),

  // ------------------------------ actions ------------------------------
  L("talking", "action", "a person talking"),
  L("presenting", "action", "a person presenting to an audience"),
  L("typing", "action", "hands typing on a keyboard"),
  L("writing", "action", "a person writing"),
  L("walking", "action", "a person walking"),
  L("running", "action", "a person running"),
  L("driving", "action", "a person driving"),
  L("cooking", "action", "a person cooking"),
  L("eating", "action", "a person eating"),
  L("dancing", "action", "a person dancing"),
  L("exercising", "action", "a person exercising"),
  L("gaming", "action", "a person playing a video game"),
  L("meeting", "action", "people in a meeting"),
  L("interview", "action", "an interview"),
  L("unboxing", "action", "unboxing a product"),
  L("demonstration", "action", "a product demonstration"),
  L("laughing", "action", "a person laughing"),
  L("pointing", "action", "a person pointing at something"),
  L("celebrating", "action", "people celebrating"),

  // ------------------------------ objects ------------------------------
  L("laptop", "object"),
  L("phone", "object", "a smartphone"),
  L("computer", "object", "a desktop computer"),
  L("microphone", "object"),
  L("camera", "object"),
  L("headphones", "object"),
  L("book", "object"),
  L("whiteboard", "object"),
  L("television", "object", "a television screen"),
  L("car", "object"),
  L("bicycle", "object"),
  L("plant", "object", "a house plant"),
  L("coffee", "object", "a cup of coffee"),
  L("guitar", "object"),
  L("desk", "object"),
  L("window", "object"),
  L("clock", "object"),
  L("money", "object", "money or cash"),
  L("graph screen", "object", "a screen showing a financial graph"),
  L("presentation slide", "object", "a presentation slide"),
];
