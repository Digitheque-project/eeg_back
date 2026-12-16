-- Médicaments neurologiques pris par le patient (champ libre de la prescription EEG)
ALTER TABLE "eeg_demande" ADD COLUMN IF NOT EXISTS "medicamentsNeurologiques" TEXT;
