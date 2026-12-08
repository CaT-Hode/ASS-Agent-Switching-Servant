let initialization;
let frontend;

export function loadRustFrontend() {
  return initialization ??= import('../frontend-rust/.generated/ass_frontend.js').then(async module => {
    await module.default();
    frontend = module;
    return module;
  });
}

export function getRustFrontend() {
  return frontend;
}
