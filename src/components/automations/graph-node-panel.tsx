'use client'

// Painéis dos blocos que só existem no quadro em grafo (fatia 12): "Esperar" e as perguntas ("Respondeu?" e "Tem a tag?").
// Mensagem e "Verificar compra" continuam usando o MessagePanel e o VerifyPanel de sempre.
import { useEffect, useId, useState } from 'react'
import { Trash2 } from 'lucide-react'
import {
  GRAPH_LIMITS,
  describeCondition,
  describeWait,
  type GraphCondition,
  type GraphNode,
  type WaitUnit,
} from '@/lib/automations/flow-graph'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { minutesToUnitValue } from './flow-reducer'
import { reconcileTagDraft } from './graph-state'

const UNIT_ITEMS: Record<WaitUnit, string> = { min: 'Minutos', h: 'Horas', d: 'Dias' }

export interface GraphWaitPanelProps {
  no: GraphNode
  somenteLeitura: boolean
  onChange: (chave: string, valor: number, unidade: WaitUnit) => void
}

export function GraphWaitPanel({ no, somenteLeitura, onChange }: GraphWaitPanelProps) {
  const amountId = useId()
  const unitId = useId()
  const helperId = useId()
  const unidade: WaitUnit = no.unidade ?? 'min'
  const minutos = no.minutos ?? 0
  const valor = minutesToUnitValue(minutos, unidade)

  return (
    <div className="space-y-4">
      <p className="text-body text-fg-muted">
        A pessoa espera aqui antes de seguir para o próximo bloco. O tempo conta a partir do momento em que ela chegou neste bloco.
      </p>
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <div className="space-y-1.5">
          <Label htmlFor={amountId}>Quanto tempo</Label>
          <Input
            id={amountId}
            type="number"
            inputMode="numeric"
            min={0}
            value={Number.isFinite(valor) ? valor : 0}
            disabled={somenteLeitura}
            aria-describedby={helperId}
            onChange={event => onChange(no.chave, Number(event.target.value), unidade)}
            className="h-11 md:h-9"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={unitId}>Unidade</Label>
          <Select
            value={unidade}
            disabled={somenteLeitura}
            onValueChange={proxima => onChange(no.chave, valor, proxima as WaitUnit)}
          >
            <SelectTrigger id={unitId} className="h-11 w-32 md:h-9">
              <SelectValue>{UNIT_ITEMS[unidade]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(UNIT_ITEMS) as WaitUnit[]).map(item => (
                <SelectItem key={item} value={item}>
                  {UNIT_ITEMS[item]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <p id={helperId} className="text-micro text-fg-subtle">
        Agora: {describeWait(minutos)}. O máximo por caminho é {Math.floor(GRAPH_LIMITS.maxMinutosPorCaminho / 1440)} dias somando todas as esperas.
      </p>
    </div>
  )
}

export interface GraphConditionPanelProps {
  no: GraphNode
  somenteLeitura: boolean
  onChange: (chave: string, condicao: GraphCondition) => void
}

export function GraphConditionPanel({ no, somenteLeitura, onChange }: GraphConditionPanelProps) {
  const tagId = useId()
  const condicao: GraphCondition = no.condicao ?? { tipo: 'respondeu', tag: null }
  // O campo da tag tem texto LOCAL: o estado do quadro guarda a tag aparada (sem espaço nas pontas), e um campo controlado por ele
  // engoliria o espaço no meio da digitação ("não receber mais" viraria "nãorecebermais"). O texto do campo só é refeito pelo estado
  // quando o estado mudou por outro caminho (outra pergunta selecionada, quadro recarregado).
  const tagSalva = condicao.tag ?? ''
  const [rascunho, setRascunho] = useState(tagSalva)
  useEffect(() => {
    setRascunho(atual => reconcileTagDraft(atual, tagSalva))
  }, [tagSalva, no.chave])

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line-subtle bg-surface-inset p-3.5 text-micro text-fg-muted">
        <p className="font-semibold text-fg">{describeCondition(condicao)}</p>
        <p className="mt-1">
          Esta pergunta tem duas saídas. Puxe a linha da bolinha verde (Sim) e da bolinha vermelha (Não) até o próximo bloco de cada caminho.
          Se uma saída ficar sem linha, a pessoa termina ali.
        </p>
      </div>

      {condicao.tipo === 'tem_tag' ? (
        <div className="space-y-1.5">
          <Label htmlFor={tagId}>Nome da tag</Label>
          <Input
            id={tagId}
            value={rascunho}
            maxLength={GRAPH_LIMITS.maxTag}
            disabled={somenteLeitura}
            placeholder="Exemplo: cliente"
            onChange={event => {
              setRascunho(event.target.value)
              onChange(no.chave, { tipo: 'tem_tag', tag: event.target.value })
            }}
            onBlur={() => setRascunho(atual => atual.trim())}
            className="h-11 md:h-9"
          />
          <p className="text-micro text-fg-subtle">Maiúscula, acento e minúscula valem igual. A tag pode estar em qualquer cadastro da mesma pessoa (mesmo telefone ou e-mail) e precisa estar na pessoa no momento da pergunta.</p>
        </div>
      ) : (
        <p className="text-micro text-fg-subtle">
          Conta como resposta qualquer mensagem que a pessoa mandar depois do evento que iniciou esta automação.
        </p>
      )}
    </div>
  )
}

export interface GraphDeleteBarProps {
  rotulo: string
  somenteLeitura: boolean
  onDelete: () => void
}

export function GraphDeleteBar({ rotulo, somenteLeitura, onDelete }: GraphDeleteBarProps) {
  if (somenteLeitura) return null
  return (
    <div className="space-y-2 border-t border-line-subtle pt-4">
      <p className="text-micro text-fg-subtle">
        Apagar tira o bloco e as linhas dele. Se ele tinha uma linha chegando e uma saindo, as duas se ligam sozinhas.
      </p>
      <Button
        type="button"
        variant="outline"
        onClick={onDelete}
        className="focus-ring h-11 w-full cursor-pointer border-rose-500/30 bg-rose-500/10 text-rose-700 hover:bg-rose-500/20 hover:text-rose-800 dark:text-rose-300 dark:hover:text-rose-200 md:h-9"
      >
        <Trash2 size={14} aria-hidden="true" />
        <span>{rotulo}</span>
      </Button>
    </div>
  )
}
