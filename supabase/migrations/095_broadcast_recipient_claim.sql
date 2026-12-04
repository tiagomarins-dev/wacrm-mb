-- ============================================================
-- 095_broadcast_recipient_claim.sql — reserva atômica de recipients
--
-- Mais de um remetente pode drenar a mesma broadcast ao mesmo tempo:
-- dois ticks do cron sobrepostos (o scheduler desiste da resposta HTTP,
-- mas o processo Next continua drenando; restart no meio do envio) e o
-- loop de "Enviar agora" do navegador junto com o cron, que também pega
-- broadcasts 'sending'. Sem reserva, todos leem os mesmos recipients
-- 'pending' e cada um manda a mensagem.
--
-- Modelo: lease por linha. O recipient continua 'pending' (status,
-- trigger de contadores, UI e webhook não mudam); `claimed_at` marca
-- quem está com ele. Quem chama claim_broadcast_recipients recebe só
-- linhas livres ou com lease vencido, e a reserva é feita num único
-- UPDATE ... FOR UPDATE SKIP LOCKED: duas chamadas simultâneas nunca
-- devolvem a mesma linha.
--
-- Lease vencido = o processo que reservou morreu antes de gravar o
-- resultado; a linha volta a ser elegível. Recipient que já tem
-- whatsapp_message_id nunca é devolvido (não está mais 'pending' e,
-- por garantia, o filtro exige whatsapp_message_id IS NULL).
--
-- Idempotente — safe to run multiple times.
-- ============================================================

ALTER TABLE broadcast_recipients
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

-- Reserva até p_limit recipients pendentes de uma broadcast e devolve
-- os ids reservados. Cron e navegador chamam a mesma função, então
-- dividem a broadcast sem repetir destinatário. p_lease_seconds precisa ser bem maior que o tempo
-- máximo de um drain: um lease que vence com o envio ainda em curso
-- deixa outra execução pegar a mesma linha.
CREATE OR REPLACE FUNCTION public.claim_broadcast_recipients(
  p_broadcast_id UUID,
  p_limit INT,
  p_lease_seconds INT DEFAULT 600
)
RETURNS TABLE (id UUID)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  UPDATE broadcast_recipients r
     SET claimed_at = NOW()
   WHERE r.id IN (
     SELECT c.id
       FROM broadcast_recipients c
      WHERE c.broadcast_id = p_broadcast_id
        AND c.status = 'pending'
        AND c.whatsapp_message_id IS NULL
        AND (c.claimed_at IS NULL
             OR c.claimed_at < NOW() - make_interval(secs => p_lease_seconds))
      ORDER BY c.created_at, c.id
      LIMIT GREATEST(p_limit, 0)
      FOR UPDATE SKIP LOCKED
   )
  RETURNING r.id;
END;
$$;

-- SECURITY INVOKER: roda com a RLS de quem chama. O cron (service-role)
-- alcança todas as broadcasts; o navegador (authenticated) só reserva
-- linhas que a policy broadcast_recipients_modify (017) já o deixa
-- atualizar. anon não tem uso para ela.
REVOKE ALL ON FUNCTION public.claim_broadcast_recipients(UUID, INT, INT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_broadcast_recipients(UUID, INT, INT) FROM anon;
GRANT EXECUTE ON FUNCTION public.claim_broadcast_recipients(UUID, INT, INT) TO authenticated, service_role;

-- Varredura do claim: pendentes de uma broadcast. Parcial para ficar
-- pequeno (a maioria das linhas sai de 'pending' logo após o envio).
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_pending_claim
  ON broadcast_recipients (broadcast_id, created_at)
  WHERE status = 'pending';
