/** The seated torso drops toward the cushion, with its head and attachments still full size. */
export const SIT_DROP = 0.20;
// Hip height above the feet.
const SIT_HIP = 0.30;

// A diagonal mitre across the hips meets its reflected lower half edge to edge.
// Side-on, reflecting the source art preserves its width and length.
export const SIT_GLSL = `
const float SIT_HIP = ${SIT_HIP.toFixed(2)};
const float SIT_DROP = ${SIT_DROP.toFixed(2)};
// Signed coordinates of the outside hip corner, relative to the centre of
// its small fillet, in sprite heights. The other quadrants keep their art.
vec3 seatCorner(vec2 p, float look) {
  if (look == 2.0) return vec3(p.x * 0.42, p.y + SIT_HIP - SIT_DROP - 0.045, 1.0);
  if (look != 1.0 && look != 3.0) return vec3(0.0);
  return vec3(vec2(look == 1.0 ? -p.x : p.x, p.y + SIT_HIP - SIT_DROP) - vec2(0.078), 0.0);
}
vec2 seatNormal(float look) {
  if (look == 1.0) return vec2(-0.70710678, 0.70710678);
  if (look == 3.0) return vec2(0.70710678, 0.70710678);
  return vec2(0.0, 1.0);
}
float seatCut(vec2 p, float look) {
  vec2 n = seatNormal(look);
  return dot(p - vec2(0.0, -SIT_HIP), vec2(-n.x, n.y));
}
vec2 seatLeg(vec2 p, float look) {
  // Looking along the viewing axis, the straight legs project onto the depth
  // direction in this oblique view. Their width is unchanged.
  if (look == 0.0) return vec2(p.x, -SIT_HIP + (p.y + SIT_HIP) * 0.60);
  vec2 n = seatNormal(look);
  return p - 2.0 * dot(p - vec2(0.0, -SIT_HIP), n) * n;
}
`;

export const SEAT_CORNER_GLSL = `
float seatCornerRadius(vec3 p) {
  return p.y > 0.0 && (p.x > 0.0 || p.z > 0.5) ? length(p.xy) : 0.0;
}
bool seatCornerCut(vec3 p) {
  return seatCornerRadius(p) > 0.073;
}
`;
