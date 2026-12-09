// Copyright 2021 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {iam_v1} from '@googleapis/iam';
import {SecretManagerServiceClient} from '@google-cloud/secret-manager';
import {Storage} from '@google-cloud/storage';
import {logger} from 'gcf-utils';

export class SecretRotator {
  iamClient: iam_v1.Iam;
  secretManagerClient?: SecretManagerServiceClient;
  storageClient?: Storage;

  constructor(
    iamClient: iam_v1.Iam,
    secretManagerClient?: SecretManagerServiceClient,
    storageClient?: Storage
  ) {
    this.iamClient = iamClient;
    this.secretManagerClient = secretManagerClient;
    this.storageClient = storageClient;
  }

  public async createServiceAccountKey(
    client: iam_v1.Iam,
    serviceAccountProjectId: string,
    serviceAccountEmail: string
  ) {
    const name = `projects/${serviceAccountProjectId}/serviceAccounts/${serviceAccountEmail}`;
    const key = await client.projects.serviceAccounts.keys.create({
      name,
      requestBody: {
        privateKeyType: 'TYPE_GOOGLE_CREDENTIALS_FILE',
      },
    });
    if (!key.data.privateKeyData) {
      throw new Error('unable to return data');
    }
    return Buffer.from(key.data.privateKeyData, 'base64');
  }

  public async deleteExpiredServiceAccountKeys(
    client: iam_v1.Iam,
    serviceAccountProjectId: string,
    serviceAccountEmail: string
  ) {
    const name = `projects/${serviceAccountProjectId}/serviceAccounts/${serviceAccountEmail}`;
    const keys = await client.projects.serviceAccounts.keys.list({
      name,
    });
    if (keys.data['keys']) {
      for (const key of keys.data['keys']) {
        if (
          key.name &&
          key.validBeforeTime &&
          new Date(key.validBeforeTime).getTime() <
            new Date(Date.now()).getTime()
        ) {
          logger.info(
            `deleting expired keys for ${serviceAccountEmail}: ${key.name}`
          );
          await client.projects.serviceAccounts.keys.delete({name: key.name});
        }
      }
    }
  }

  public async updateSecret(
    secretsClient: SecretManagerServiceClient,
    secretManagerProjectId: string,
    secretName: string,
    data: Buffer
  ) {
    const parent = `projects/${secretManagerProjectId}/secrets/${secretName}`;
    const [version] = await secretsClient.addSecretVersion({
      parent,
      payload: {
        data,
      },
    });
    return version.name;
  }

  /**
   * Uploads a rotated service account JSON key to a GCS object.
   * Intended for legacy CI jobs that read an exported key file from GCS while
   * migrating to keyless authentication. Sets Cache-Control (defaulting to
   * "no-cache") so consumers pick up the rotated key immediately.
   */
  public async uploadToGcs(
    storageClient: Storage,
    bucketName: string,
    objectName: string,
    data: Buffer,
    cacheControl = 'no-cache'
  ) {
    await storageClient.bucket(bucketName).file(objectName).save(data, {
      contentType: 'application/json',
      metadata: {
        cacheControl,
      },
    });
    return `gs://${bucketName}/${objectName}`;
  }

  public async rotateSecret(
    serviceAccountProjectId: string,
    serviceAccountEmail: string,
    secretManagerProjectId: string,
    secretName: string
  ) {
    if (!this.secretManagerClient) {
      throw new Error('Secret Manager client is not configured');
    }
    logger.info(
      `creating new key for service account: ${serviceAccountEmail} (${serviceAccountProjectId})`
    );

    await this.deleteExpiredServiceAccountKeys(
      this.iamClient,
      serviceAccountProjectId,
      serviceAccountEmail
    );

    const serviceAccountKey = await this.createServiceAccountKey(
      this.iamClient,
      serviceAccountProjectId,
      serviceAccountEmail
    );
    logger.info(`updating secret: ${secretName} (${secretManagerProjectId})`);

    const version = await this.updateSecret(
      this.secretManagerClient,
      secretManagerProjectId,
      secretName,
      serviceAccountKey
    );
    logger.info(`updated secret: ${version}`);
  }

  public async rotateGcsSecret(
    serviceAccountProjectId: string,
    serviceAccountEmail: string,
    bucketName: string,
    objectName: string,
    cacheControl = 'no-cache'
  ) {
    if (!this.storageClient) {
      throw new Error('Storage client is not configured');
    }
    logger.info(
      `creating new key for service account: ${serviceAccountEmail} (${serviceAccountProjectId})`
    );

    await this.deleteExpiredServiceAccountKeys(
      this.iamClient,
      serviceAccountProjectId,
      serviceAccountEmail
    );

    const serviceAccountKey = await this.createServiceAccountKey(
      this.iamClient,
      serviceAccountProjectId,
      serviceAccountEmail
    );
    logger.info(`updating GCS object: gs://${bucketName}/${objectName}`);

    const uri = await this.uploadToGcs(
      this.storageClient,
      bucketName,
      objectName,
      serviceAccountKey,
      cacheControl
    );
    logger.info(`updated GCS object: ${uri}`);
  }
}
