// jsdom has <dialog> but not showModal: it opens and takes the autofocus, without the top layer or an inert page.
HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
  this.querySelector<HTMLElement>('[autofocus]')?.focus();
};
