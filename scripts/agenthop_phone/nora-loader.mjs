if (new URLSearchParams(location.search).get('view') === 'nora') {
  import('./nora-render.mjs')
    .then(({renderNora}) => renderNora(document.getElementById('call-panel')))
    .catch(error => console.warn('Nora is using her still portrait.', error));
}
