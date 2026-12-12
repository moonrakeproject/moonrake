export interface EclipseController {
  replay: () => void;
  destroy: () => void;
}

export interface MountEclipseArgs {
  canvas: HTMLCanvasElement;
  section: HTMLElement;
  reducedMotion: boolean;
  startSettled?: boolean;
}

const VERTEX_SHADER = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;

varying vec2 v_uv;

uniform vec2 u_res;
uniform float u_hero_h;
uniform float u_progress;
uniform float u_raw;
uniform float u_time;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 aces(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

void main() {
  float heroH = max(u_hero_h, 1.0);
  float heroAspect = u_res.x / heroH;
  float yFromHeroBottom = (gl_FragCoord.y - (u_res.y - heroH)) / heroH;
  float xNorm = gl_FragCoord.x / max(u_res.x, 1.0);
  vec2 p = vec2(gl_FragCoord.x / heroH, yFromHeroBottom);

  vec3 obsidian = vec3(0.0549, 0.0627, 0.0667);

  float t = clamp(u_progress, 0.0, 1.0);
  float raw = clamp(u_raw, 0.0, 1.0);
  float breathe = sin(u_time * 0.38) * 0.003 * smoothstep(0.9, 1.0, raw);

  // Full monumental dark sphere extending unbroken down the 100svh viewport
  float cxFactor = mix(0.68, 0.78, smoothstep(0.9, 1.8, heroAspect));
  vec2 planetCenter = vec2(heroAspect * cxFactor, -0.46);
  float planetRadius = mix(0.96, 1.16, smoothstep(0.9, 1.8, heroAspect));

  // Wide, unmistakably visible orbital travel along the planet's curved limb:
  // Starts low on the left limb (~156 deg) where light wakes early, then glides all the way up
  // along the dark curve to the 10:45 apex (~114 deg) directly behind the workspace frame!
  float sunAngle = mix(2.72, 2.00, t) + breathe * 1.4;
  // Already close enough to the limb early on so you genuinely WATCH the moving hotspot travel up the arc
  float sunDepth = mix(-0.14, -0.012, smoothstep(0.0, 0.75, t)) + breathe;
  vec2 sunDir = vec2(cos(sunAngle), sin(sunAngle));
  vec2 sunPos = planetCenter + sunDir * (planetRadius + sunDepth);

  vec2 fromCenter = p - planetCenter;
  float distCenter = length(fromCenter);
  float sdf = distCenter - planetRadius;
  vec2 radialDir = fromCenter / max(distCenter, 0.0001);

  float aa = 1.6 / heroH;
  float outsideMask = smoothstep(-aa, aa, sdf);

  // Opening darkness (0.00 -> 0.06) -> travelling hotspot wakes early (0.06 -> 0.35) ->
  // climbs into a warm crest behind the hero (0.40 -> 0.78) -> settles into calm, crisp resting eclipse
  float wake = smoothstep(0.03, 0.26, raw);
  float peakRise = smoothstep(0.18, 0.85, t);
  float crestPhase = clamp((t - 0.14) / 0.82, 0.0, 1.0);
  float crestWave = pow(max(sin(crestPhase * 3.14159265), 0.0), 1.35);
  float lightEnergy = wake * 0.22 + peakRise * 0.44 + crestWave * 0.30;

  float sunAlign = max(dot(radialDir, sunDir), 0.0);
  float rimWrap = pow(sunAlign, 6.0);
  float rimTight = pow(sunAlign, 24.0);
  float rimWide = pow(sunAlign, 2.8);

  float dSun = length(p - sunPos);

  vec3 colWhiteGold = vec3(1.0, 0.93, 0.84);
  vec3 colVermilion = vec3(0.88, 0.27, 0.10);
  vec3 colEmber = vec3(0.36, 0.065, 0.02);

  // ── 1. TRAVELLING SOLAR CORONA (physically occluded by the dark planet) ──
  float grazingFlare = 0.0009 / (dSun * dSun + 0.0012);
  float limbHugs = exp(-max(sdf, 0.0) * 28.0) * rimTight;
  float innerCorona = exp(-max(sdf, 0.0) * 16.0) * rimWrap * 0.95;
  float midCorona = exp(-dSun * 6.2) * 0.30;
  float outerHaze = exp(-dSun * 3.1) * 0.095 + exp(-max(sdf, 0.0) * 6.8) * rimWide * 0.085;

  vec3 skyLight = vec3(0.0);
  skyLight += colWhiteGold * (grazingFlare * 0.22 + limbHugs * 0.86) * (wake * 0.35 + peakRise * 0.65 + crestWave * 0.35);
  skyLight += colVermilion * (innerCorona * 0.56 + midCorona * 0.36) * lightEnergy;
  skyLight += colEmber * outerHaze * (0.2 + 0.8 * lightEnergy);

  // ── 2. OCCLUDING PLANET SURFACE + TRAVELLING DIFFRACTION RIM ──
  // Starts completely invisible in obsidian at t = 0; only the lit side near the travelling sun carves out
  float localReveal = wake * (0.35 + 0.65 * rimWide) + peakRise * 0.65;
  float sphereShade = clamp(1.0 - (-sdf / planetRadius), 0.0, 1.0);
  float limbLift = pow(sphereShade, 7.5) * rimWide;
  vec3 litPlanetSurface = obsidian * (0.76 + 0.18 * pow(sphereShade, 3.0));
  litPlanetSurface += vec3(0.05, 0.044, 0.042) * limbLift * (0.4 + lightEnergy);
  vec3 planetSurface = mix(obsidian, litPlanetSurface, clamp(localReveal, 0.0, 1.0));

  float edgeBand = exp(-abs(sdf) * 330.0);
  float edgeGlow = exp(-abs(sdf) * 90.0);
  vec3 rimColor = mix(vec3(0.75, 0.79, 0.81), colWhiteGold, pow(sunAlign, 6.0) * (0.4 + 0.6 * peakRise));
  vec3 edgeLight = rimColor * edgeBand * (wake * 0.35 + 1.05 * pow(sunAlign, 3.8) * (peakRise * 0.78 + crestWave * 0.45));
  edgeLight += colVermilion * edgeGlow * rimWrap * 0.28 * lightEnergy;

  vec3 linearColor = mix(planetSurface, obsidian + skyLight, outsideMask);
  linearColor += edgeLight;

  vec3 lit = aces(linearColor);
  vec3 col = mix(obsidian, max(lit, obsidian * 0.88), wake);

  // Relax left readability mask gently while the sun travels up the lower-left limb,
  // then settle calmly into deep obsidian behind the headline
  float leftKeepCalm = smoothstep(0.18, 0.66, xNorm);
  float leftAllowance = mix(0.10, 0.36, crestWave * (1.0 - peakRise * 0.5));
  col = mix(mix(obsidian, col, leftAllowance), col, leftKeepCalm);

  float topFade = smoothstep(1.0, 0.76, yFromHeroBottom);
  col = mix(obsidian, col, 0.36 + 0.64 * topFade);

  // Fine 35mm monochrome grain kills 8-bit dark banding
  float grain = hash12(gl_FragCoord.xy) - 0.5;
  float fineGrain = hash12(gl_FragCoord.xy * 0.5 + vec2(17.3, 41.7)) - 0.5;
  col += (grain * 0.009 + fineGrain * 0.005);

  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl: WebGLRenderingContext): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

// Graceful S-curve into a long, weightless orbital deceleration
function easeOrbital(x: number): number {
  const c = Math.min(Math.max(x, 0), 1);
  if (c < 0.25) {
    const u = c / 0.25;
    return 0.12 * u * u;
  }
  const u = (c - 0.25) / 0.75;
  return 0.12 + 0.88 * (1 - (1 - u) ** 3.2);
}

function mount({
  canvas,
  section,
  reducedMotion,
  startSettled = false,
}: MountEclipseArgs): EclipseController | null {
  const ctx = canvas.getContext("webgl", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  });
  if (!(ctx instanceof WebGLRenderingContext)) {
    return null;
  }
  const gl = ctx;
  const program = createProgram(gl);
  if (!program) {
    return null;
  }

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

  const posLoc = gl.getAttribLocation(program, "a_pos");
  const resLoc = gl.getUniformLocation(program, "u_res");
  const heroHLoc = gl.getUniformLocation(program, "u_hero_h");
  const progressLoc = gl.getUniformLocation(program, "u_progress");
  const rawLoc = gl.getUniformLocation(program, "u_raw");
  const timeLoc = gl.getUniformLocation(program, "u_time");

  gl.useProgram(program);
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  const DURATION_MS = 2900;
  let startTime = startSettled ? performance.now() - DURATION_MS : performance.now();
  let rafId = 0;
  let visible = true;
  let destroyed = false;
  let heroHeightPx = 600;

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    const secRect = section.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    heroHeightPx = Math.max(1, Math.round((secRect.height + 64) * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
  };

  const render = (now: number) => {
    if (destroyed) return;
    resize();

    const elapsed = now - startTime;
    const raw = reducedMotion ? 1 : Math.min(elapsed / DURATION_MS, 1);
    const progress = reducedMotion ? 1 : easeOrbital(raw);
    const timeSec = reducedMotion ? 0 : Math.max(0, (elapsed - DURATION_MS) / 1000);

    gl.uniform2f(resLoc, canvas.width, canvas.height);
    gl.uniform1f(heroHLoc, heroHeightPx);
    gl.uniform1f(progressLoc, progress);
    gl.uniform1f(rawLoc, raw);
    gl.uniform1f(timeLoc, timeSec);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    if (!reducedMotion && visible) {
      rafId = requestAnimationFrame(render);
    } else {
      rafId = 0;
    }
  };

  const schedule = () => {
    if (destroyed || rafId !== 0) return;
    rafId = requestAnimationFrame(render);
  };

  const ro = new ResizeObserver(() => {
    resize();
    if (reducedMotion || rafId === 0) {
      render(performance.now());
    }
  });
  ro.observe(section);

  const io = new IntersectionObserver(
    (entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) {
        schedule();
      } else if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
    { threshold: 0.01 },
  );
  io.observe(section);

  render(startTime);

  return {
    replay() {
      if (destroyed) return;
      startTime = performance.now();
      visible = true;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      render(startTime);
    },
    destroy() {
      destroyed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      ro.disconnect();
      io.disconnect();
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}

export const eclipseGl = { mount };
