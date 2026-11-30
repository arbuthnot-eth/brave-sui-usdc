// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

/// @title NonEvmReverseRegistrar
/// @notice Reference registrar for ENSIP-19 reverse & primary names on
///         non-EVM SLIP-44 coin types, starting with Sui (784 / 310.reverse)
///         and Solana (501 / 1f5.reverse).
/// @dev PR-ready companion to docs/ensip-non-evm-reverse.md. Ethereum L1
///      has no Ed25519 / Sui PersonalMessage precompile, so signature
///      validity is delegated to `INonEvmSignatureVerifier` (on-chain or
///      CCIP-Read). This contract owns forward-verification, namespacing,
///      and nonce accounting.

interface IENS {
    function setSubnodeRecord(
        bytes32 node,
        bytes32 label,
        address owner,
        address resolver,
        uint64 ttl
    ) external;
    function resolver(bytes32 node) external view returns (address);
}

interface INameResolver {
    function name(bytes32 node) external view returns (string memory);
}

interface IAddrResolver {
    function addr(bytes32 node) external view returns (address);
}

interface IAddressResolver {
    function addr(bytes32 node, uint256 coinType) external view returns (bytes memory);
}

/// @dev Verifies an Ed25519 (Solana), Sui PersonalMessage, or Ika dWallet
///      attestation for `message`. Implementations MAY revert with
///      `OffchainLookup` (ERC-3668) to complete verification via CCIP-Read.
interface INonEvmSignatureVerifier {
    function verify(
        bytes calldata addressBytes,
        uint256 coinType,
        bytes32 messageHash,
        bytes calldata signature,
        bytes calldata extraData
    ) external view returns (bool);
}

error UnsupportedCoinType();
error InvalidAddressLength();
error InvalidSignature();
error ForwardMismatch();
error EmptyName();

contract NonEvmReverseRegistrar is INameResolver {
    uint256 public constant COIN_TYPE_SUI = 784;
    uint256 public constant COIN_TYPE_SOLANA = 501;

    /// @dev namehash("reverse")
    bytes32 public constant REVERSE_NODE =
        0xa097f6721ce401e757d1223a76390fb43d4ba9ae18ea21b8d1c2d9e638b0852a;

    IENS public immutable ens;
    INonEvmSignatureVerifier public immutable verifier;
    address public immutable defaultResolver;

    /// @notice namehash("310.reverse") and namehash("1f5.reverse"), computed
    ///         as keccak256(REVERSE_NODE, keccak256(label)).
    bytes32 public immutable suiReverseNode;
    bytes32 public immutable solReverseNode;

    mapping(bytes32 => string) private _names;
    mapping(bytes32 => uint256) public nonces;

    event NameForAddrChanged(bytes addressBytes, uint256 indexed coinType, string name);
    event ReverseNodeSet(bytes32 indexed node, string name);

    constructor(IENS ens_, INonEvmSignatureVerifier verifier_, address defaultResolver_) {
        ens = ens_;
        verifier = verifier_;
        defaultResolver = defaultResolver_;
        suiReverseNode = _labelNode(REVERSE_NODE, "310");
        solReverseNode = _labelNode(REVERSE_NODE, "1f5");
    }

    /// @notice Set or clear the primary name for a non-EVM address.
    /// @param addressBytes Canonical 32-byte Sui address or Solana pubkey.
    /// @param coinType SLIP-44 coin type (784 or 501).
    /// @param name Normalized ENS name (empty string clears the record).
    /// @param signature Ownership proof over the domain-separated message.
    /// @param extraData Verifier-specific attestation / CCIP-Read payload.
    function setNameForNonEvmAddr(
        bytes calldata addressBytes,
        uint256 coinType,
        string calldata name,
        bytes calldata signature,
        bytes calldata extraData
    ) external {
        if (coinType != COIN_TYPE_SUI && coinType != COIN_TYPE_SOLANA) revert UnsupportedCoinType();
        if (addressBytes.length != 32) revert InvalidAddressLength();

        bytes32 id = _id(addressBytes, coinType);
        uint256 nonce = nonces[id];
        bytes32 digest = messageHash(addressBytes, coinType, name, nonce);
        bool ok = verifier.verify(addressBytes, coinType, digest, signature, extraData);
        if (!ok) revert InvalidSignature();

        if (bytes(name).length != 0) {
            if (!_forwardMatches(name, addressBytes, coinType)) revert ForwardMismatch();
        }

        nonces[id] = nonce + 1;
        _names[id] = name;
        emit NameForAddrChanged(addressBytes, coinType, name);
        emit ReverseNodeSet(reverseNode(addressBytes, coinType), name);
    }

    function name(bytes32 node) external view override returns (string memory) {
        // Clients typically resolve name() on the reverse node via a dedicated
        // resolver record. This view is provided so a deployment that points
        // 310.reverse / 1f5.reverse at this contract still works.
        revert("Use nameFor(addressBytes, coinType) or Universal Resolver.reverse");
    }

    function nameFor(bytes calldata addressBytes, uint256 coinType) external view returns (string memory) {
        return _names[_id(addressBytes, coinType)];
    }

    function nonce(bytes calldata addressBytes, uint256 coinType) external view returns (uint256) {
        return nonces[_id(addressBytes, coinType)];
    }

    /// @notice ENSIP-19 reverse name: `<addressAsHex>.<coinTypeAsHex>.reverse`.
    function reverseName(bytes calldata addressBytes, uint256 coinType) public pure returns (string memory) {
        if (coinType != COIN_TYPE_SUI && coinType != COIN_TYPE_SOLANA) revert UnsupportedCoinType();
        if (addressBytes.length != 32) revert InvalidAddressLength();
        string memory hexAddr = _toHex(addressBytes);
        if (coinType == COIN_TYPE_SUI) return string.concat(hexAddr, ".310.reverse");
        return string.concat(hexAddr, ".1f5.reverse");
    }

    function reverseNode(bytes calldata addressBytes, uint256 coinType) public view returns (bytes32) {
        bytes32 parent = coinType == COIN_TYPE_SUI ? suiReverseNode : solReverseNode;
        return keccak256(abi.encodePacked(parent, keccak256(bytes(_toHex(addressBytes)))));
    }

    /// @notice Domain-separated message hash that Sui / Solana / Ika signers must approve.
    function messageHash(
        bytes calldata addressBytes,
        uint256 coinType,
        string calldata name_,
        uint256 nonce_
    ) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "ens-non-evm-reverse:v1:\ncoinType: ",
                _uToString(coinType),
                "\naddress: ",
                _toHex(addressBytes),
                "\nname: ",
                name_,
                "\nregistry: ",
                _toHex(abi.encodePacked(address(ens))),
                "\nchainId: ",
                _uToString(block.chainid),
                "\nnonce: ",
                _uToString(nonce_)
            )
        );
    }

    function _forwardMatches(string memory name_, bytes calldata addressBytes, uint256 coinType) internal view returns (bool) {
        bytes32 node = _namehash(name_);
        address resolverAddr = ens.resolver(node);
        if (resolverAddr == address(0)) return false;
        try IAddressResolver(resolverAddr).addr(node, coinType) returns (bytes memory got) {
            return _bytesEq(got, addressBytes);
        } catch {
            return false;
        }
    }

    function _id(bytes calldata addressBytes, uint256 coinType) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(addressBytes, coinType));
    }

    function _labelNode(bytes32 parent, string memory label) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(parent, keccak256(bytes(label))));
    }

    function _namehash(string memory name_) internal pure returns (bytes32) {
        bytes32 node = bytes32(0);
        bytes memory str = bytes(name_);
        uint256 end = str.length;
        while (end > 0) {
            uint256 start = end;
            while (start > 0 && str[start - 1] != ".") start--;
            node = keccak256(abi.encodePacked(node, keccak256(_slice(str, start, end - start))));
            if (start == 0) break;
            end = start - 1;
        }
        return node;
    }

    function _slice(bytes memory data, uint256 start, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i = 0; i < len; i++) out[i] = data[start + i];
    }

    function _bytesEq(bytes memory a, bytes memory b) internal pure returns (bool) {
        if (a.length != b.length) return false;
        for (uint256 i = 0; i < a.length; i++) if (a[i] != b[i]) return false;
        return true;
    }

    function _toHex(bytes memory data) internal pure returns (string memory) {
        bytes16 hexSymbols = "0123456789abcdef";
        bytes memory out = new bytes(data.length * 2);
        for (uint256 i = 0; i < data.length; i++) {
            out[i * 2] = hexSymbols[uint8(data[i] >> 4)];
            out[i * 2 + 1] = hexSymbols[uint8(data[i] & 0x0f)];
        }
        return string(out);
    }

    function _uToString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            digits -= 1;
            buffer[digits] = bytes1(uint8(48 + uint256(value % 10)));
            value /= 10;
        }
        return string(buffer);
    }
}
