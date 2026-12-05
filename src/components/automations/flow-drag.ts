// Conta pura do "arrastar para reordenar" do canvas. Sem React e sem @xyflow/react, para testar sem a biblioteca.

export interface DragSlot {
  chave: string
  /** Topo do bloco no desenho do fluxo (posição calculada, não a do ponteiro). */
  y: number
  altura: number
}

/**
 * Onde o bloco arrastado vai ficar na lista (índice 0 = primeiro).
 * Compara o centro do bloco solto com o centro dos outros blocos; passou do centro de um, fica depois dele.
 * Devolve -1 se a chave não está na lista.
 */
export function computeDropIndex(
  slots: readonly DragSlot[],
  chave: string,
  yArrastado: number,
): number {
  const origem = slots.find(slot => slot.chave === chave)
  if (!origem) return -1
  const centro = yArrastado + origem.altura / 2
  let indice = 0
  for (const slot of slots) {
    if (slot.chave === chave) continue
    if (centro > slot.y + slot.altura / 2) indice += 1
    else break
  }
  return indice
}

/** Trava o movimento na vertical: o bloco só sobe e desce, nunca sai da coluna. */
export function lockHorizontal(
  posicao: { x: number; y: number },
  xOriginal: number,
): { x: number; y: number } {
  return { x: xOriginal, y: posicao.y }
}

/**
 * Gesto por tipo de aparelho (decisão da fatia 11).
 * Ponteiro fino (mouse): arrastar o fundo move a tela, roda do mouse rola a PÁGINA, Ctrl/Cmd + roda e pinça do touchpad dão zoom.
 * Ponteiro grosso (celular): um dedo no fundo ou no bloco ROLA A PÁGINA; dois dedos dão zoom e movem a tela;
 * só a alça do bloco (touch-action: none) é arrastada com um dedo.
 */
export interface ViewportGestures {
  panOnDrag: boolean
  panOnScroll: boolean
  zoomOnScroll: boolean
  zoomOnPinch: boolean
  zoomOnDoubleClick: boolean
  preventScrolling: boolean
}

export function viewportGesturesFor(pointerCoarse: boolean): ViewportGestures {
  return {
    panOnDrag: !pointerCoarse,
    panOnScroll: false,
    zoomOnScroll: false,
    zoomOnPinch: true,
    zoomOnDoubleClick: !pointerCoarse,
    preventScrolling: false,
  }
}
