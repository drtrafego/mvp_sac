import { redirect } from 'next/navigation'

// O "Atender agora" foi retirado do SAC (ordem do Gastão em 04/12/2026: "retira o atender agora de todo o SAC,
// achei ele sem funcionalidade"). O endereço continua existindo só para não dar 404 em favoritos e para quem
// entra direto por ele (proxy.ts): vai para as Conversas.
export default function AtenderAgoraPage() {
  redirect('/inbox')
}
