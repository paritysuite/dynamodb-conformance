// Helpers for the DynamoDB Streams tests.

import { DescribeStreamCommand, type Shard, type StreamDescription } from '@aws-sdk/client-dynamodb-streams'
import { ddbStreams } from './client.js'

/** DescribeStream with the whole shard list, following LastEvaluatedShardId. */
export async function describeStream(StreamArn: string): Promise<StreamDescription & { Shards: Shard[] }> {
  const shards: Shard[] = []
  let description: StreamDescription | undefined
  let ExclusiveStartShardId: string | undefined
  do {
    const page = await ddbStreams.send(new DescribeStreamCommand({ StreamArn, ExclusiveStartShardId }))
    description = page.StreamDescription
    shards.push(...(description?.Shards ?? []))
    ExclusiveStartShardId = description?.LastEvaluatedShardId
  } while (ExclusiveStartShardId)
  return { ...description, Shards: shards }
}
