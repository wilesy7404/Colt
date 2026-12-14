export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'three') {
    return nextResolve(new URL('../vendor/three.module.js', import.meta.url).href, context);
  }
  return nextResolve(specifier, context);
}
