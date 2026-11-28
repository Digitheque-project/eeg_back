-- Champ « Note complémentaire » de la conduite à tenir retiré (28/11/2026) :
-- toujours vide pour les nouveaux comptes rendus, supprimé à la demande du service.
ALTER TABLE "eeg_resultat" DROP COLUMN IF EXISTS "noteComplementaireConduite";
