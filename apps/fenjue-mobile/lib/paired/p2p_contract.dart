const p2pDeviceProductId = 'fenjue';
const p2pRelayProductId = 'zcode';
const p2pProtocolVersion = 1;

String p2pCapabilitySigningPayload(String deviceId, int version, String role) =>
    'zcode-paired-p2p-capability/v1\n$deviceId\n$version\n$p2pRelayProductId\n$role';

class P2PSignalFields {
  final String negotiationId;
  final int sequence;
  final int issuedAt;
  final int expiresAt;
  final String kind;
  final String payload;

  const P2PSignalFields({
    required this.negotiationId,
    required this.sequence,
    required this.issuedAt,
    required this.expiresAt,
    required this.kind,
    required this.payload,
  });

  Map<String, Object?> toJson() => {
    'negotiationId': negotiationId,
    'sequence': sequence,
    'issuedAt': issuedAt,
    'expiresAt': expiresAt,
    'kind': kind,
    'payload': payload,
  };
}

String p2pSignalSigningPayload({
  required String sourceDeviceId,
  required String targetDeviceId,
  required String role,
  required P2PSignalFields fields,
}) => [
  'zcode-paired-p2p-signal/v1',
  sourceDeviceId,
  targetDeviceId,
  p2pRelayProductId,
  role,
  fields.negotiationId,
  fields.kind,
  '${fields.sequence}',
  '${fields.issuedAt}',
  '${fields.expiresAt}',
  fields.payload,
].join('\n');

bool validP2PNegotiationId(String value) => RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
).hasMatch(value);
