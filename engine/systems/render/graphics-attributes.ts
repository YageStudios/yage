/** Owns the interleaved upload storage. Its shape stays independent of the GraphicsGeometry
 * subclasses so V8 can keep numeric reads/writes unboxed in the packing loop. */
export class GraphicsAttributes {
  private floats = new Float32Array(0);
  private colors = new Uint32Array(this.floats.buffer);

  write(points: number[], uvs: number[], colors: number[], textureIds: number[]) {
    const needed = points.length * 3;
    if (this.floats.length < needed) {
      let capacity = Math.max(1536, this.floats.length * 2);
      while (capacity < needed) capacity *= 2;
      this.floats = new Float32Array(capacity);
      this.colors = new Uint32Array(this.floats.buffer);
    }
    const f32 = this.floats, u32 = this.colors;
    for (let i = 0, p = 0; i < points.length / 2; i++) {
      f32[p++] = points[i * 2]; f32[p++] = points[i * 2 + 1];
      f32[p++] = uvs[i * 2]; f32[p++] = uvs[i * 2 + 1];
      u32[p++] = colors[i]; f32[p++] = textureIds[i];
    }
    // Draw calls and indices delimit live vertices. Capacity can be uploaded without creating
    // a new typed-array view whenever an animated shape changes its vertex count.
    return f32;
  }
}
