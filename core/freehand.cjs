const { codexModelId } = require('./models.cjs');

const API_KEY_ENV = 'ASS_FREEHAND_API_KEY';

function freehandModels(providers) {
  return providers.filter(p => p.enabled && p.apiKey).flatMap(provider =>
    provider.models.filter(model => model.enabled && model.wireApi !== 'systemone').map(model => ({
      id: codexModelId(provider.id, model.model), provider, model,
    })));
}

module.exports = { API_KEY_ENV, freehandModels };
