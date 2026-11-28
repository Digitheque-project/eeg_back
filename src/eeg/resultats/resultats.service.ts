import { NotificationExternalService } from '../external/notification-external.service';
import { PrescriptionClientService } from '../external/prescription-client.service';
import { PatientLookupService } from '../patients/patient-lookup.service';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RectifierResultatDto } from './dto/rectifier-resultat.dto';
import { UploadClientService } from '../external/upload-client.service';
import { AuditService } from '../audit/audit.service';
import * as path from 'path';

@Injectable()
export class ResultatsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadClient: UploadClientService,
    private readonly auditService: AuditService,
    private readonly notificationService: NotificationExternalService,
    private readonly prescriptionClient: PrescriptionClientService,
    private readonly patientLookup: PatientLookupService,
  ) {}

  // ─── Upload image tracé (PNG/JPG uniquement) ───────────────────────
  // Stockée sur le service upload centralisé du CHU (plus de disque local) —
  // `fichierImagePath` contient désormais le filename renvoyé par ce
  // service (clé pour le récupérer), pas un chemin disque.
  async uploadImageTrace(
    demandeId: string,
    fichier: Express.Multer.File,
    technicienId: string,
    token?: string,
  ) {
    if (!fichier) {
      throw new BadRequestException('Fichier image requis');
    }

    // Vérifier extension
    const ext = path.extname(fichier.originalname).toLowerCase();
    if (!['.png', '.jpg', '.jpeg'].includes(ext)) {
      throw new BadRequestException(
        'Seuls les formats PNG et JPG sont acceptés',
      );
    }

    const demande = await this.prisma.eegDemande.findUnique({
      where: { id: demandeId },
    });
    if (!demande)
      throw new NotFoundException(`Demande ${demandeId} introuvable`);

    // Une image ne doit pas être rattachée à une demande annulée (le
    // résultat deviendrait un orphelin dans les archives).
    if (demande.statut === 'ANNULEE') {
      throw new BadRequestException(
        'Impossible d’uploader une image : la demande est annulée',
      );
    }

    // Contrôle d'immutabilité : bloquer l'upload si le résultat est déjà figé
    const existant = await this.prisma.eegResultat.findUnique({
      where: { demandeId },
    });
    if (existant?.estImmutable) {
      throw new BadRequestException(
        'Ce résultat est immuable et ne peut plus être modifié directement (utiliser la rectification)',
      );
    }

    const uploaded = await this.uploadClient.uploadFile(
      fichier.buffer,
      fichier.originalname,
      fichier.mimetype,
      token,
    );

    if (existant) {
      return this.prisma.eegResultat.update({
        where: { demandeId },
        data: {
          fichierImagePath: uploaded.filename,
          nomFichierImage: fichier.originalname,
        },
      });
    }

    // medecinValidateurId n'est PAS renseigné ici : à ce stade, seul le
    // tracé a été uploadé par un TECHNICIEN, aucune validation médicale n'a
    // eu lieu (estImmutable reste false). Il est toujours écrasé par
    // archiverResultat (medecinValidateurId: chefId) — le laisser vide
    // jusque-là évite d'afficher le technicien comme "médecin validateur"
    // d'un résultat encore en brouillon si la demande était annulée avant
    // archivage.
    return this.prisma.eegResultat.create({
      data: {
        demandeId,
        fichierImagePath: uploaded.filename,
        nomFichierImage: fichier.originalname,
      },
    });
  }

  // ─── Récupération de l'image tracé (pour affichage) ────────────────
  async getImageTrace(
    demandeId: string,
    token?: string,
  ): Promise<{ data: Buffer; contentType: string; nomFichier: string }> {
    const resultat = await this.prisma.eegResultat.findUnique({
      where: { demandeId },
      select: { fichierImagePath: true, nomFichierImage: true },
    });
    if (!resultat?.fichierImagePath) {
      throw new NotFoundException('Aucune image pour cette demande');
    }
    const { data, contentType } = await this.uploadClient.getFile(
      resultat.fichierImagePath,
      token,
    );
    return { data, contentType, nomFichier: resultat.nomFichierImage ?? 'trace' };
  }

  // ─── Rectification d'un résultat immuable ─────────────────────────
  async rectifierResultat(
    resultatId: string,
    dto: RectifierResultatDto,
    auteurId: string,
    role: string,
  ) {
    const resultat = await this.prisma.eegResultat.findUnique({
      where: { id: resultatId },
      include: { demande: { select: { patientId: true, numeroEEG: true, prescriptionSourceId: true, urgence: true } } },
    });
    if (!resultat) {
      throw new NotFoundException(`Résultat ${resultatId} introuvable`);
    }

    // Seul un résultat immuable (déjà validé) peut être rectifié
    if (!resultat.estImmutable) {
      throw new BadRequestException(
        'Seul un résultat immuable peut être rectifié',
      );
    }

    // Champs du compte rendu — cf. ArchiverResultatDto / formulaire papier réel
    const CHAMPS_CLINIQUES = [
      'aeActuel',
      'age1ereCrise',
      'dpm',
      'typeCrises',
      'autresRc',
      'dateDerniereCrise',
      'activiteDeFond',
      'anomaliesAuRepos',
      'testActivationHpn',
      'testActivationSli',
      'conclusion',
      'conduiteATenir',
      // Rubriques du compte rendu officiel CHUA — rectifiables au même
      // titre que le reste du document.
      'etatEveil',
      'conditions',
      'noteComplementaireConclusion',
      'noteComplementaireConduite',
    ] as const;

    const ancienneVersion: Record<string, string | null> = {};
    const nouvelleVersion: Record<string, string> = {};
    const miseAJour: Record<string, string | number> = {
      version: resultat.version + 1,
    };

    for (const champ of CHAMPS_CLINIQUES) {
      const nouvelleValeur = dto[champ];
      if (nouvelleValeur !== undefined) {
        ancienneVersion[champ] = resultat[champ];
        nouvelleVersion[champ] = nouvelleValeur;
        miseAJour[champ] = nouvelleValeur;
      }
    }

    // Créer la trace de rectification (audit trail) — snapshot avant/après
    await this.prisma.eegRectification.create({
      data: {
        resultatId,
        auteurId,
        motif: dto.motif,
        ancienneVersion,
        nouvelleVersion,
      },
    });

    const resultatMaj = await this.prisma.eegResultat.update({
      where: { id: resultatId },
      data: miseAJour,
      include: { rectifications: true },
    });

    await this.auditService.log({
      utilisateurId: auteurId,
      role,
      action: 'MODIFICATION',
      entite: 'EegResultat',
      entiteId: resultatId,
      patientId: resultat.demande.patientId,
      demandeId: resultat.demandeId,
      detail: { type: 'rectification', motif: dto.motif, champs: Object.keys(nouvelleVersion) },
    });

    // Compte rendu corrigé : c'est le prescripteur qui doit le savoir (il a
    // peut-être déjà lu l'ancienne version), pas le service EEG (28/11/2026).
    Promise.resolve(this.prescriptionClient.findDemandeEegById(resultat.demande.prescriptionSourceId ?? ''))
      .then(async (source) => {
        if (!source?.serviceIdSource) return null;
        const pat = resultat.demande.patientId
          ? await this.patientLookup.getPatientInfo(resultat.demande.patientId).catch(() => null)
          : null;
        const nom = [pat?.prenom, pat?.nom].filter(Boolean).join(' ').trim() || 'le patient';
        return this.notificationService.sendNotification({
          type: 'RESULTAT_DISPONIBLE',
          motif: `Compte rendu EEG corrigé pour ${nom} (motif : ${dto.motif}) — à relire`,
          urgence: resultat.demande.urgence,
          sourceServiceId: source.serviceIdSource,
          sourceServiceName: 'EEG',
          patientId: resultat.demande.patientId,
          sentAt: new Date().toISOString(),
        });
      })
      .catch(() => undefined);

    return resultatMaj;
  }
}
